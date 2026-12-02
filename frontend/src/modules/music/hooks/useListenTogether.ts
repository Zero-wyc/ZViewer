import { portableMusicCoverUrl } from '../utils/neteaseImage'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import { useShallow } from 'zustand/react/shallow'
import { useRoomStore } from '@/store/roomStore'
import { useSystemSettingsStore } from '@/store/systemSettingsStore'
import { initialMusicVolume } from '../utils/volume'
import {
  advancePersonalFm,
  fetchPersonalFmPool,
  usePersonalFmStore,
} from '../personal-fm'
import type { FetchFmPoolOptions, FmSongItem } from '../personal-fm'
import {
  ROOM_MEDIA_TEARDOWN_EVENT,
  type RoomMediaTeardownDetail,
} from '@/lib/mediaTeardown'
import { apiGet, getApiUrl } from '../musicApi'
import { appendAuthToken } from '@/modules/player/services/url-proxy'
import { buildProxyUrl } from '@/modules/player/services/url-proxy'
import { resolveBilibiliWithOptions } from '@/modules/bilibili/bilibiliApi'
import { resolveBilibiliViaCli } from '@/modules/bilibili/cliApi'
import { getActiveCliProxyUrl } from '@/modules/movie-source/resolver'
import { message } from '@/components/ui/message'
import { compensatePositionSec } from '../utils/syncMath'
import { needsMusicAlign } from '../utils/serverSync'
import {
  useMusicStore,
  musicItemKey,
  parseMusicKey,
  activeQueueOf,
} from '../store'
import { useMusicSettingsStore, normalizeMusicLevel } from '../store-settings'
import {
  resolveBilibiliAudioWithFallback,
  selectBilibiliAudioStream,
} from '../utils/bilibiliAudioStream'
import { resolveBiliPartMeta } from '../bilibiliPlaylist'
import { loudnessNormalizer } from '../audio/loudnessNormalizer'
import {
  MUSIC_SOCKET_EVENT,
  SYNC_ALIGN_THRESHOLD_SEC,
  MUSIC_CHECK_STATUS_INTERVAL_MS,
  SERVER_HEARTBEAT_STALE_MS,
} from '../constants'
import type {
  MusicCheckStatusAckData,
  MusicControlRequest,
  MusicControlResponse,
  MusicQueueItem,
  MusicSyncHeartbeatPayload,
  MusicSyncState,
  PlayMode,
  NcmSong,
} from '../types'
import {
  BILI_DEFAULT_QN,
  beginBiliResolve,
  biliResolvingPromises,
  biliVideoSourceKey,
  commitBiliResolve,
  getCachedBiliAudioUrl,
  invalidateBiliAudioUrl,
  isBiliAudioStale,
  noteBiliRefreshed,
  setCachedBiliAudioUrl,
  setCachedBiliVideoSource,
  setBiliStandbyUrl,
  takeBiliStandbyUrl,
} from './biliAudioCache'
import { playAudioWithRetry } from './audioElement'
import { useAudioEngine } from './useAudioEngine'
import { refreshAccessToken } from '@/lib/api'
import { isAccessTokenExpired } from '@/lib/authTransport'
import { createBilibiliAudioRenewal } from './bilibiliAudioRenewal'
import { useQueueAdvance } from './useQueueAdvance'
import { t } from '@/i18n'

/** Socket 事件名，常量定义在 constants.ts */
const MUSIC_EVENT = MUSIC_SOCKET_EVENT

/** music:get-state 的 ack：syncState 为服务器推算的权威状态，从未播放时为 null */
interface GetStateResponse {
  success: boolean
  message?: string
  queue?: MusicQueueItem[]
  syncState?: MusicSyncState | null
  /** 服务器当前时间（毫秒；旧后端缺省） */
  serverTs?: number
  /** 缺省按旧后端处理；false 时直接进入自主控制 */
  hostOnline?: boolean
}

/** 房主心跳广播间隔（毫秒）；心跳是服务器基线更新通道，观众不直接消费 */
const HOST_HEARTBEAT_INTERVAL_MS = 2000

/** B站 相关推荐一次加入的条数上限（手动「自动推荐」与列表末尾自动扩展均为前 3 条） */
const BILI_RECOMMEND_LIMIT = 3

/** 私人漫游续播失败的重试退避（毫秒）：2s/5s/10s，三次后提示 */
const FM_ADVANCE_RETRY_DELAYS = [2000, 5000, 10000]

/** 流失效自愈退避（毫秒）：元素进入 error 态时 play() 持续被拒，换地址重载可恢复 */
const STREAM_RECOVER_BACKOFF_MS = [0, 1500, 4000]

/** 瞬时 MediaError.code：1 加载中止、2 网络抖动，重连同一地址即可，无需重新解析 */
const TRANSIENT_MEDIA_ERRORS = new Set([1, 2])

/** /api/stream/bilibili/related 返回的相关推荐条目 */
interface BiliRelatedItem {
  bvid: string
  cid?: number
  title: string
  pic: string
  upName?: string
  duration?: number
}

/** 相关推荐条目 key（队列去重与 markBiliRecommended 共用） */
function biliRecKey(r: BiliRelatedItem): string {
  return `bili:${r.bvid}:${r.cid ?? 0}`
}

/** 相关推荐 → queue-upsert 载荷：补一次视频详情把合集名/总时长换成分P名/分P时长 */
async function biliRecToUpsertItem(r: BiliRelatedItem) {
  const meta = await resolveBiliPartMeta(r.bvid, r.cid ?? 0, r.title)
  // 多分P总时长不能当分P时长，缺失置 0
  const durationSec =
    meta.durationSec > 0
      ? meta.durationSec
      : meta.multiPart
        ? 0
        : r.duration || 0
  return {
    songId: 0,
    name: meta.name,
    artist: r.upName || t('哔哩哔哩'),
    album: meta.album,
    cover: portableMusicCoverUrl(r.pic),
    durationMs: Math.round(durationSec * 1000),
    vip: false,
    biliBvid: r.bvid,
    biliCid: r.cid ?? 0,
    recommended: true,
  }
}

/** 拉相关推荐：去重房间队列已有条目后取前 3 条，剔除无 bvid/cid 的条目 */
async function fetchBiliRecs(bvid: string): Promise<BiliRelatedItem[]> {
  const { data } = await apiGet<{ items?: BiliRelatedItem[] }>(
    `/api/stream/bilibili/related?bvid=${bvid}`
  )
  const recs = data?.items ?? []
  const existing = new Set(useMusicStore.getState().queue.map(musicItemKey))
  return recs
    .filter((r) => r.bvid && r.cid && !existing.has(biliRecKey(r)))
    .slice(0, BILI_RECOMMEND_LIMIT)
}

/** 音质档位兜底值 */
const FALLBACK_STREAM_LEVEL = 'exhigh'

/** 控制动作的中文描述（房主端申请提示文案） */
const CONTROL_ACTION_TEXT: Record<MusicControlRequest['action'], string> = {
  pause: '暂停',
  play: '继续播放',
  next: '切换下一首',
  prev: '切换上一首',
  addQueue: '添加歌曲到播放列表',
  seek: '调节播放进度',
  playItem: '切换歌曲',
}

/** 音乐本地音量持久化 key */
const VOLUME_STORAGE_KEY = 'zc-music-volume'

/** 读取持久化音量（0-1），缺失时用服务器默认值 */
function loadPersistedVolume(): number {
  const fallback = useSystemSettingsStore.getState().roomDefaultMusicVolume
  try {
    const saved = localStorage.getItem(VOLUME_STORAGE_KEY)
    return initialMusicVolume(saved, fallback)
  } catch {
    return initialMusicVolume(null, fallback)
  }
}

/**
 * 构建音频流代理地址：附加 token（媒体元素无法带 Authorization 头）与 roomId
 * 无网易云凭证时后端回退房主凭证；档位实时读取，非法回退 exhigh
 * 格式 ?songId=<id>&level=exhigh[&direct=1]
 */
function buildStreamUrl(
  item: MusicQueueItem,
  roomId: string | undefined
): string {
  // B站 条目地址在 playBiliSong 解析时写入缓存
  if (isBiliItem(item)) {
    const mapKey = `${item.biliBvid}:${item.biliCid ?? 0}`
    return getCachedBiliAudioUrl(mapKey) ?? ''
  }
  const roomParam = roomId ? `&roomId=${encodeURIComponent(roomId)}` : ''
  const level = normalizeMusicLevel(
    useMusicSettingsStore.getState().level || FALLBACK_STREAM_LEVEL
  )
  // 直链模式：后端 302 到 CDN，加载失败直接报错
  const directParam = useMusicSettingsStore.getState().directSource
    ? '&direct=1'
    : ''
  return appendAuthToken(
    `${getApiUrl()}/api/music/stream?songId=${item.songId}&level=${level}${roomParam}${directParam}`
  )
}

/** 从同步状态解析曲目 key（trackKey 权威，兼容旧 trackSongId） */
function syncKeyOf(payload: MusicSyncState): string | null {
  if (payload.trackKey != null) return payload.trackKey
  return payload.trackSongId != null ? `ncm:${payload.trackSongId}` : null
}

/** B站 本地插播条目判定（biliBvid 存在即 B站 音频源） */
function isBiliItem(item: MusicQueueItem): boolean {
  return typeof item.biliBvid === 'string' && item.biliBvid.length > 0
}

/**
 * 解析 B站 音频直链（写缓存并返回）
 * force 跳过缓存取新签名；variant='mp4' 在 DASH 签名反复失效时换 MP4 整片
 * 写入走代际提交，旧解析不会覆盖新地址
 */
async function resolveBiliAudio(
  item: MusicQueueItem,
  opts?: { force?: boolean; variant?: 'default' | 'mp4'; noCache?: boolean }
): Promise<{ playUrl: string; durationMs: number }> {
  if (!item.biliBvid) throw new Error(t('缺少 B站 视频信息'))
  const mapKey = `${item.biliBvid}:${item.biliCid ?? 0}`
  if (!opts?.force) {
    const cached = getCachedBiliAudioUrl(mapKey)
    if (cached) return { playUrl: cached, durationMs: item.durationMs }
  }
  const pageUrl = `https://www.bilibili.com/video/${item.biliBvid}`
  const proxyUrl = useMusicSettingsStore.getState().musicVideoCli
    ? getActiveCliProxyUrl()
    : null
  const gen = opts?.noCache ? 0 : beginBiliResolve(mapKey)
  let playUrl: string
  let videoUrl: string | undefined
  let videoCodec: string | undefined
  let audioCodec: string | undefined
  let format: string
  let durationMs = item.durationMs
  if (proxyUrl) {
    // CLI 高画质：DASH 音轨 m4s，本地代理 URL
    const r = await resolveBilibiliViaCli(
      proxyUrl,
      item.biliBvid,
      item.biliCid,
      undefined,
      false,
      true
    )
    if (!r.audioUrl && !r.videoUrl) {
      throw new Error(t('未获取到音频地址'))
    }
    playUrl = (r.audioUrl ?? r.videoUrl) as string
    videoUrl = r.videoUrl
    videoCodec = r.videoCodec
    audioCodec = r.audioCodec
    format = r.format ?? (r.audioUrl ? 'dash' : 'mp4')
    if (r.duration) durationMs = Math.round(r.duration * 1000)
  } else if (opts?.variant === 'mp4') {
    // 降级重解析：只取 MP4 整片
    const r = await resolveBilibiliWithOptions(
      pageUrl,
      BILI_DEFAULT_QN,
      undefined,
      { preferMp4: true, cid: item.biliCid }
    )
    playUrl = buildProxyUrl(selectBilibiliAudioStream(r))
    videoUrl = r.videoUrl
    videoCodec = r.videoCodec
    audioCodec = r.audioCodec
    format = 'mp4'
    if (r.duration) durationMs = Math.round(r.duration * 1000)
  } else {
    // Prefer the independent audio track and preserve the selected part's CID.
    // The media proxy supplies the Referer required by Bilibili's CDN.
    const r = await resolveBilibiliAudioWithFallback((options) =>
      resolveBilibiliWithOptions(pageUrl, BILI_DEFAULT_QN, undefined, {
        ...options,
        cid: item.biliCid,
      })
    )
    playUrl = buildProxyUrl(selectBilibiliAudioStream(r))
    videoUrl = r.videoUrl
    videoCodec = r.videoCodec
    audioCodec = r.audioCodec
    format = r.format ?? (r.audioUrl ? 'dash' : 'mp4')
    if (r.duration) durationMs = Math.round(r.duration * 1000)
  }
  // noCache：结果只进 standby，不改缓存地址（自愈要按失效前地址比对）
  if (opts?.noCache) return { playUrl, durationMs }
  commitBiliResolve(mapKey, gen, {
    url: playUrl,
    videoUrl,
    qn: BILI_DEFAULT_QN,
    durationMs,
  })
  // 同次解析产物供歌词页背景复用；codec/duration 必须带上，DASH 建 MPD 要用
  if (videoUrl) {
    setCachedBiliVideoSource(
      biliVideoSourceKey(item.biliBvid, item.biliCid ?? 0, BILI_DEFAULT_QN),
      {
        url: videoUrl,
        audioUrl: format === 'dash' ? playUrl : undefined,
        format,
        videoCodec,
        audioCodec,
        duration: durationMs / 1000,
      }
    )
  }
  return { playUrl, durationMs }
}

export interface UseListenTogetherOptions {
  socket: Socket | null
  roomId: string | undefined
  /** 是否为房主（房主为同步源：直接控制 + 广播 + 心跳） */
  isHost: boolean
  /** 当前用户名（观众申请控制时随请求发送，房主提示文案用） */
  username?: string
}

export interface UseListenTogetherResult {
  /** 播放/暂停切换（拥有直接控制权时生效，否则由 UI 走申请流程） */
  togglePlay: () => void
  /** 下一首（按播放模式计算目标） */
  next: () => void
  /** 上一首（按播放模式计算目标） */
  prev: () => void
  /** 跳转到指定进度（秒） */
  seek: (sec: number) => void
  /** 切换播放模式（房主切换并广播同步） */
  setPlayMode: (mode: PlayMode) => void
  /** 播放指定曲目（按队列条目，替代 songId 签名） */
  playSong: (item: MusicQueueItem) => void
  /** 播放 B站 音频：解析后本地插播，不入队不同步；默认插到当前之后 */
  playBiliSong: (
    item: MusicQueueItem,
    opts?: { insertAfterCurrent?: boolean }
  ) => Promise<void>
  /** 自动推荐：拉当前 B站 视频的相关推荐前 3 条插到当前之后，返回加入/申请条数 */
  addBiliRecommendations: (canManage: boolean) => Promise<number>
  /** 观众：向房主申请控制（暂停/继续/切歌） */
  requestControl: (
    action: MusicControlRequest['action'],
    positionSec?: number,
    item?: MusicControlRequest['item']
  ) => void
  /** 房主：通过观众当前的控制申请（执行动作 + 应答申请者） */
  approveControl: () => void
  /** 房主：拒绝观众当前的控制申请（仅应答申请者） */
  rejectControl: () => void
  /** 当前播放的队列条目（queue + currentKey 匹配，无播放时 null） */
  currentSong: MusicQueueItem | null
  /** 是否拥有直接控制权（房主或房主离线时的观众） */
  canControl: boolean
  /** 房主是否离线（观众端心跳超时判定） */
  hostOffline: boolean
  /** 播放器左上角提示文字（自动消失逻辑由组件实现） */
  syncNotice: string | null
  /** 提示类别：approval = 待审批申请（房主端渲染通过/拒绝按钮） */
  syncNoticeKind: 'info' | 'approval'
  /** 设置提示文字（null 清除；kind 标记是否为待审批申请） */
  setSyncNotice: (notice: string | null, kind?: 'info' | 'approval') => void
  /** 本地播放音量（0-1，仅本地生效不参与房间同步） */
  volume: number
  /** 设置本地播放音量（0-1，持久化到 localStorage；0 视为静音） */
  setVolume: (volume: number) => void
  /** 启动 FM 会话；确认入队后播放，候选耗尽时自动补拉 */
  playFmSong: (song: NcmSong) => Promise<boolean>
  /** 当前主音频元素（惰性创建；预载升格时会被替换，可视化消费方需感知） */
  getAudio: () => HTMLAudioElement | null
}

/**
 * 一起听核心：音频引擎 + 房主/观众同步
 * 元素生命周期在 useAudioEngine，本 hook 只决定播什么
 * 房主直接控制并广播；观众进度以服务器每 2s 心跳为权威，差 >2s 才 seek
 * 控制走申请制；hostOffline 时观众自主控制
 */
export function useListenTogether({
  socket,
  roomId,
  isHost,
  username,
}: UseListenTogetherOptions): UseListenTogetherResult {
  const {
    queue,
    currentKey,
    playMode,
    hostOffline,
    syncNotice,
    syncNoticeKind,
    setSyncNotice,
    biliItem,
  } = useMusicStore(
    useShallow((s) => ({
      queue: s.queue,
      currentKey: s.currentKey,
      playMode: s.playMode,
      hostOffline: s.hostOffline,
      syncNotice: s.syncNotice,
      syncNoticeKind: s.syncNoticeKind,
      setSyncNotice: s.setSyncNotice,
      biliItem: s.biliItem,
    }))
  )

  // 本地音量（仅本地生效）
  const [volume, setVolumeState] = useState(loadPersistedVolume)
  const volumeAdjustedRef = useRef(false)
  const fmPlayRequestRef = useRef(0)
  /** 音频加载失败处理器，引擎经 ref 调用以避免绑定时捕获旧闭包 */
  const audioErrorHandlerRef = useRef<(() => boolean) | null>(null)
  /** 流失效自愈处理器，同样经 ref 供引擎调用 */
  const audioStreamErrorRef = useRef<(() => boolean) | null>(null)

  /** 观众最近收到服务器心跳的时间戳（0=未收到）；房主心跳仅在失联超时后作 fallback */
  const lastServerHeartbeatAtRef = useRef(0)
  /** 房主端待审批的观众申请 */
  const pendingControlRef = useRef<MusicControlRequest | null>(null)
  /** 用户音量镜像（0–1，未乘响度均衡增益；UI 与持久化都用它） */
  const userVolumeRef = useRef(volume)
  /** 实际写入元素的音量 = 用户音量 × 均衡增益（引擎创建元素时读取） */
  const volumeRef = useRef(volume)
  // 事件回调经 ref 读取最新身份
  const socketRef = useRef(socket)
  const roomIdRef = useRef(roomId)
  const isHostRef = useRef(isHost)
  const usernameRef = useRef(username)

  const { currentQueueIdxRef, peekNextSong, computeTargetSong, resetShuffle } =
    useQueueAdvance()

  /** ended 处理器的最新实现（经 ref 间接调用） */
  const endedHandlerRef = useRef<() => void>(() => {})

  /** 队列条目 → 音频流地址（roomId 经 ref 实时读取，供引擎预载与加载使用） */
  const buildUrl = useCallback(
    (item: MusicQueueItem) => buildStreamUrl(item, roomIdRef.current),
    []
  )

  const { audioRef, getAudio, playSource, reloadAt, stopAll, dispose } =
    useAudioEngine({
      volumeRef,
      endedHandlerRef,
      onErrorRef: audioErrorHandlerRef,
      onStreamErrorRef: audioStreamErrorRef,
      peekNextSong,
      buildUrl,
      currentKey,
      queue,
      playMode,
    })

  /** 写入音量 = 用户音量 × 均衡增益；静音只由用户音量决定 */
  const applyOutputVolume = useCallback(() => {
    const effective = Math.min(
      1,
      Math.max(0, userVolumeRef.current * loudnessNormalizer.getGain())
    )
    volumeRef.current = effective
    const audio = audioRef.current
    if (!audio) return
    audio.muted = userVolumeRef.current === 0
    audio.volume = effective
  }, [audioRef])

  useEffect(() => {
    // 增益由均衡器逐步给出
    loudnessNormalizer.setGainListener(applyOutputVolume)
    return () => loudnessNormalizer.setGainListener(null)
  }, [applyOutputVolume])

  // 关闭均衡时不建 AudioContext、不跑定时器
  const volumeNormalize = useMusicSettingsStore((s) => s.volumeNormalize)
  useEffect(() => {
    loudnessNormalizer.setEnabled(volumeNormalize)
    applyOutputVolume()
    return () => loudnessNormalizer.setEnabled(false)
  }, [volumeNormalize, applyOutputVolume])

  useEffect(() => {
    userVolumeRef.current = volume
    applyOutputVolume()
  }, [volume, applyOutputVolume])

  useEffect(() => {
    socketRef.current = socket
    roomIdRef.current = roomId
    isHostRef.current = isHost
    usernameRef.current = username
  }, [socket, roomId, isHost, username])

  // 设置可能晚于挂载返回，未手调时才应用
  useEffect(() => {
    const applyDefault = () => {
      if (volumeAdjustedRef.current) return
      const value = loadPersistedVolume()
      userVolumeRef.current = value
      setVolumeState(value)
      applyOutputVolume()
    }
    const unsubscribe = useSystemSettingsStore.subscribe(applyDefault)
    void useSystemSettingsStore.getState().fetchSettings()
    return unsubscribe
  }, [applyOutputVolume])

  /** 构造同步状态快照（广播与房主心跳共用） */
  const buildSyncPayload = useCallback((): MusicSyncState => {
    const audio = audioRef.current
    const store = useMusicStore.getState()
    const parsed = parseMusicKey(store.currentKey)
    return {
      // trackKey 为权威同步字段；trackSongId 仅兼容旧客户端
      trackSongId: parsed && parsed.source === 'ncm' ? parsed.songId : null,
      trackKey: store.currentKey,
      isPlaying: audio ? !audio.paused : false,
      positionSec: audio ? audio.currentTime : 0,
      playMode: store.playMode,
      updatedAt: Date.now(),
    }
  }, [audioRef])

  /** 房主广播同步状态；overrides 纠正 audio 事件异步生效的时间差 */
  const broadcastSyncState = useCallback(
    (overrides?: {
      /** 强制以指定 key 作为当前曲目广播（换曲时 audio 事件尚未生效） */
      keyOverride?: string | null
      isPlaying?: boolean
      positionSec?: number
      playMode?: PlayMode
    }) => {
      const currentSocket = socketRef.current
      const currentRoomId = roomIdRef.current
      if (!currentSocket || !currentRoomId || !isHostRef.current) return
      const payload = buildSyncPayload()
      if (overrides?.keyOverride !== undefined) {
        const targetKey = overrides.keyOverride
        const parsed = parseMusicKey(targetKey)
        payload.trackSongId =
          parsed && parsed.source === 'ncm' ? parsed.songId : null
        payload.trackKey = targetKey
      }
      if (overrides?.isPlaying !== undefined) {
        payload.isPlaying = overrides.isPlaying
      }
      if (overrides?.positionSec !== undefined) {
        payload.positionSec = overrides.positionSec
      }
      if (overrides?.playMode !== undefined) {
        payload.playMode = overrides.playMode
      }
      currentSocket.emit(MUSIC_EVENT.SYNC_STATE, {
        roomId: currentRoomId,
        // 附发出时刻，服务器写侧补偿传输延迟
        clientTs: Date.now(),
        ...payload,
      })
    },
    [buildSyncPayload]
  )

  /** 加载队列条目并起播；预载升格由引擎处理 */
  /** loadAndPlaySong 的 latest-ref（懒解析完成后经 ref 重新触发，规避自引用） */
  const loadAndPlaySongRef = useRef<
    (item: MusicQueueItem, positionSec: number, shouldPlay: boolean) => void
  >(() => {})

  const loadAndPlaySong = useCallback(
    (item: MusicQueueItem, positionSec: number, shouldPlay: boolean) => {
      // B站 条目未解析时先解析再加载；同 key 去重
      if (isBiliItem(item) && item.biliBvid) {
        const mapKey = `${item.biliBvid}:${item.biliCid ?? 0}`
        if (getCachedBiliAudioUrl(mapKey) == null) {
          const inflight = biliResolvingPromises.get(mapKey)
          if (inflight) {
            // 并发解析中：完成后重放本请求；失败时静默放弃（错误已由首次请求提示）
            void inflight.then(() => {
              if (getCachedBiliAudioUrl(mapKey) != null) {
                loadAndPlaySongRef.current(item, positionSec, shouldPlay)
              }
            })
            return
          }
          const notice = useMusicStore.getState().setSyncNotice
          notice(t('正在解析 B站 视频音频…'))
          const resolving = resolveBiliAudio(item)
            .then(() => {
              notice(null)
              loadAndPlaySongRef.current(item, positionSec, shouldPlay)
            })
            .catch((err) => {
              notice(null)
              message.error(
                err instanceof Error ? err.message : t('B站 音频解析失败')
              )
            })
            .finally(() => {
              biliResolvingPromises.delete(mapKey)
            })
          biliResolvingPromises.set(mapKey, resolving)
          return
        }
      }
      const url = buildStreamUrl(item, roomIdRef.current)
      useMusicStore.getState().setCurrentKey(musicItemKey(item))
      // 按引用锚定播放实例，区分重复条目；非队列条目置 -1
      currentQueueIdxRef.current = activeQueueOf(
        useMusicStore.getState()
      ).indexOf(item)

      // 加载与起播交给引擎；trackKey 用于响度增益缓存
      playSource(url, positionSec, shouldPlay, musicItemKey(item))
    },
    [playSource, currentQueueIdxRef]
  )
  // 渲染后同步 latest-ref
  useEffect(() => {
    loadAndPlaySongRef.current = loadAndPlaySong
  }, [loadAndPlaySong])

  /** 本次失效自愈的已尝试次数（换曲 / 恢复播放 / 用户手动点播放时清零） */
  const streamRecoverAttemptsRef = useRef(0)
  /** 退避重试定时器 */
  const streamRecoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  /** 正在进行一次自愈（解析/重载中），避免 error 连发触发并发重建 */
  const streamRecoverInFlightRef = useRef(false)
  /** 恢复后的计数归还定时器（稳定播放一段时间才认为真的好了） */
  const streamRecoverResetRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  /** 已静默续签过的曲目 key（每首一次）；续签本身也要一次 playurl */
  const standbyRefreshedKeyRef = useRef<string | null>(null)

  /** 取消排队中的自愈 */
  const cancelStreamRecover = useCallback(() => {
    if (streamRecoverTimerRef.current) {
      clearTimeout(streamRecoverTimerRef.current)
      streamRecoverTimerRef.current = null
    }
    if (streamRecoverResetRef.current) {
      clearTimeout(streamRecoverResetRef.current)
      streamRecoverResetRef.current = null
    }
    streamRecoverInFlightRef.current = false
  }, [])

  /**
   * 流失效自愈：换新地址从断点续播；返回 true 表示已接管
   * 分级：瞬时中断同址重连 → 备用直链 → 作废缓存重解析（签名未变则换 MP4）→ 提示
   */
  const recoverPlayback = useCallback(
    (code?: number): boolean => {
      const store = useMusicStore.getState()
      const key = store.currentKey
      if (key == null) return false
      if (streamRecoverInFlightRef.current) return true
      const item =
        store.queue.find((q) => musicItemKey(q) === key) ??
        (store.biliItem != null && musicItemKey(store.biliItem) === key
          ? store.biliItem
          : null)
      // 曲目已不在队列：交上层提示
      if (!item) return false
      const attempt = streamRecoverAttemptsRef.current
      if (attempt >= STREAM_RECOVER_BACKOFF_MS.length) return false
      streamRecoverAttemptsRef.current = attempt + 1
      streamRecoverInFlightRef.current = true

      // 断点取自元素的 currentTime
      const audio = audioRef.current
      const positionSec =
        audio != null && Number.isFinite(audio.currentTime)
          ? audio.currentTime
          : store.positionSec

      const notifyPlaying = () => {
        // 换源瞬间补一次播放广播，覆盖 2s 心跳的暂停窗口
        if (isHostRef.current) {
          broadcastSyncState({ keyOverride: key, isPlaying: true, positionSec })
        }
      }

      /** 稳定播放一小段后才归还重试额度 */
      const settled = () => {
        streamRecoverInFlightRef.current = false
        if (streamRecoverResetRef.current) {
          clearTimeout(streamRecoverResetRef.current)
        }
        streamRecoverResetRef.current = setTimeout(() => {
          streamRecoverResetRef.current = null
          streamRecoverAttemptsRef.current = 0
        }, 15000)
      }

      // 1. 瞬时中断：同址重连
      if (attempt === 0 && code != null && TRANSIENT_MEDIA_ERRORS.has(code)) {
        streamRecoverInFlightRef.current = false
        reloadAt(positionSec)
        notifyPlaying()
        return true
      }

      const bili = isBiliItem(item) && item.biliBvid ? item : null
      const mapKey = bili ? `${bili.biliBvid}:${bili.biliCid ?? 0}` : null
      /** 失效前地址，用于判断签名是否真的换了 */
      const staleUrl = mapKey ? getCachedBiliAudioUrl(mapKey) : null
      // 2. 备用地址：取出即用
      const standbyUrl = mapKey ? takeBiliStandbyUrl(mapKey) : null
      if (mapKey) {
        if (standbyUrl) setCachedBiliAudioUrl(mapKey, standbyUrl)
        else invalidateBiliAudioUrl(mapKey)
      }

      const run = () => {
        streamRecoverTimerRef.current = null
        // 等待期间切歌则放弃自愈
        if (useMusicStore.getState().currentKey !== key) {
          streamRecoverInFlightRef.current = false
          return
        }
        if (!bili || !mapKey) {
          // 网易云：重新 load 同一代理地址
          loadAndPlaySong(item, positionSec, true)
          notifyPlaying()
          settled()
          return
        }
        if (standbyUrl) {
          playSource(standbyUrl, positionSec, true, key)
          notifyPlaying()
          settled()
          return
        }
        void (async () => {
          try {
            // token 过期会让新地址仍 401，先续登录态（失败不阻断）
            if (isAccessTokenExpired()) {
              try {
                await refreshAccessToken()
              } catch {
                // 续登录失败仍尝试重解析
              }
            }
            const next = await resolveBiliAudio(bili, { force: true })
            let playUrl = next.playUrl
            if (staleUrl && playUrl === staleUrl) {
              // 签名未变（有效期内原样返回）则换 MP4 要新签名
              try {
                const alt = await resolveBiliAudio(bili, {
                  force: true,
                  variant: 'mp4',
                })
                if (alt.playUrl !== staleUrl) playUrl = alt.playUrl
              } catch {
                // MP4 失败则保留 DASH 结果
              }
            }
            if (useMusicStore.getState().currentKey !== key) {
              streamRecoverInFlightRef.current = false
              return
            }
            playSource(playUrl, positionSec, true, key)
            notifyPlaying()
            settled()
          } catch (err) {
            streamRecoverInFlightRef.current = false
            console.warn('[useListenTogether] 直链重解析失败:', err)
            if (
              streamRecoverAttemptsRef.current >=
              STREAM_RECOVER_BACKOFF_MS.length
            ) {
              message.error(t('音频加载失败，请稍后重试或切换其他曲目'))
            }
          }
        })()
      }
      const delay = STREAM_RECOVER_BACKOFF_MS[attempt]
      if (delay <= 0) run()
      else streamRecoverTimerRef.current = setTimeout(run, delay)
      return true
    },
    [audioRef, loadAndPlaySong, broadcastSyncState, reloadAt, playSource]
  )

  // 错误回调经 ref 取最新实现
  useEffect(() => {
    audioStreamErrorRef.current = recoverPlayback
  }, [recoverPlayback])

  /** 直链过软 TTL 仍在播时预解析新地址进 standby（每首一次），不写回缓存 */
  useEffect(() => {
    if (currentKey == null) return
    const maybeRefresh = () => {
      const store = useMusicStore.getState()
      if (!store.isPlaying || store.currentKey !== currentKey) return
      if (standbyRefreshedKeyRef.current === currentKey) return
      const item =
        store.queue.find((q) => musicItemKey(q) === currentKey) ??
        (store.biliItem != null && musicItemKey(store.biliItem) === currentKey
          ? store.biliItem
          : null)
      if (!item || !isBiliItem(item) || !item.biliBvid) return
      const mapKey = `${item.biliBvid}:${item.biliCid ?? 0}`
      if (!isBiliAudioStale(mapKey)) return
      standbyRefreshedKeyRef.current = currentKey
      void resolveBiliAudio(item, { force: true, noCache: true })
        .then((r) => {
          setBiliStandbyUrl(mapKey, r.playUrl)
          noteBiliRefreshed(mapKey)
        })
        .catch(() => {
          // 续签失败不影响当前播放
        })
    }
    maybeRefresh()
    const timer = setInterval(maybeRefresh, 60_000)
    return () => clearInterval(timer)
  }, [currentKey])

  // 换曲重置自愈计数
  useEffect(() => {
    streamRecoverAttemptsRef.current = 0
    cancelStreamRecover()
  }, [currentKey, cancelStreamRecover])

  /** 按播放模式切歌并返回是否成功；房主额外广播 */
  const switchSong = useCallback(
    (direction: 'next' | 'prev'): boolean => {
      fmPlayRequestRef.current++
      usePersonalFmStore.getState().deactivate()
      const target = computeTargetSong(direction)
      if (!target) return false
      const targetKey = musicItemKey(target)
      loadAndPlaySong(target, 0, true)
      if (isHostRef.current) {
        // 显式携带目标状态，避免 play() 异步生效的时间差
        broadcastSyncState({
          keyOverride: targetKey,
          isPlaying: true,
          positionSec: 0,
        })
      }
      return true
    },
    [computeTargetSong, loadAndPlaySong, broadcastSyncState]
  )

  const fmAdvancingRef = useRef(false)
  /** tryFmContinue 的 latest-ref（重试定时器/音频失败回调经 ref 复用同一实现） */
  const tryFmContinueRef = useRef<() => boolean>(() => false)
  /** 自动续播失败后的重试定时器与连续失败次数（补拉空批次/入队失败的瞬时自愈） */
  const fmRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fmAdvanceFailuresRef = useRef(0)
  /** 最近一次「坏曲自动跳过」的时间戳（滚动窗口限流，防止在坏源之间空转） */
  const fmSkipTimesRef = useRef<number[]>([])
  /** 取消重试并清零失败次数 */
  const cancelFmRetry = useCallback(() => {
    if (fmRetryTimerRef.current) {
      clearTimeout(fmRetryTimerRef.current)
      fmRetryTimerRef.current = null
    }
    fmAdvanceFailuresRef.current = 0
  }, [])
  const refillFm = useCallback(
    (options?: FetchFmPoolOptions) =>
      fetchPersonalFmPool(async (url) => {
        const { data } = await apiGet<{ data?: FmSongItem[] }>(url)
        return Array.isArray(data?.data) ? data.data : []
      }, options),
    []
  )
  const enqueueFm = useCallback(
    (song: NcmSong, targetRoom: string) =>
      new Promise<void>((resolve, reject) => {
        const activeSocket = socketRef.current
        if (!activeSocket?.connected) {
          reject(new Error(t('未连接房间')))
          return
        }
        activeSocket.timeout(8000).emit(
          'music:queue-upsert',
          {
            roomId: targetRoom,
            item: song,
            afterCurrent: true,
          },
          (
            err: Error | null,
            response: { success?: boolean; message?: string }
          ) => {
            if (err || !response?.success)
              reject(new Error(response?.message || t('漫游歌曲入队失败')))
            else resolve()
          }
        )
      }),
    []
  )
  const playFmItem = useCallback(
    (song: NcmSong, targetRoom: string) => {
      const item: MusicQueueItem = {
        ...song,
        roomId: targetRoom,
        id: -1,
        order: 0,
        addedBy: '',
      }
      loadAndPlaySong(item, 0, true)
      broadcastSyncState({
        keyOverride: musicItemKey(item),
        isPlaying: true,
        positionSec: 0,
      })
    },
    [loadAndPlaySong, broadcastSyncState]
  )
  const tryFmContinue = useCallback((): boolean => {
    const state = useMusicStore.getState()
    const fm = usePersonalFmStore.getState()
    const targetRoom = roomIdRef.current
    // 仅房主推进共享 FM；观众等待同步，不自行添加曲目
    if (
      !isHostRef.current ||
      !targetRoom ||
      fm.activeRoomId !== targetRoom ||
      fm.activeKey == null ||
      fm.activeKey !== state.currentKey
    )
      return false
    if (fmAdvancingRef.current) return true
    fmAdvancingRef.current = true
    // 本轮续播的起点曲目：入队确认期间会话校验、失败重试都以它为准
    const fromKey = state.currentKey
    void advancePersonalFm(targetRoom, fromKey, {
      refill: refillFm,
      enqueue: (song) => enqueueFm(song, targetRoom),
      play: (song) => {
        playFmItem(song, targetRoom)
        if (usePersonalFmStore.getState().pool.length < 2)
          void refillFm().catch(() => {})
      },
      isCurrent: () =>
        roomIdRef.current === targetRoom &&
        isHostRef.current &&
        useMusicStore.getState().currentKey === fromKey,
    })
      .then(() => {
        fmAdvanceFailuresRef.current = 0
      })
      .catch((err: unknown) => {
        // 会话已失效则不重试
        const latest = usePersonalFmStore.getState()
        if (
          !isHostRef.current ||
          roomIdRef.current !== targetRoom ||
          latest.activeKey !== fromKey
        ) {
          fmAdvanceFailuresRef.current = 0
          return
        }
        const attempt = fmAdvanceFailuresRef.current
        if (attempt >= FM_ADVANCE_RETRY_DELAYS.length) {
          fmAdvanceFailuresRef.current = 0
          message.error(err instanceof Error ? err.message : t('漫游续播失败'))
          return
        }
        // 补拉空批次/入队超时：退避后重试同一首，避免漫游停在暂停态
        fmAdvanceFailuresRef.current = attempt + 1
        if (fmRetryTimerRef.current) clearTimeout(fmRetryTimerRef.current)
        fmRetryTimerRef.current = setTimeout(() => {
          fmRetryTimerRef.current = null
          tryFmContinueRef.current()
        }, FM_ADVANCE_RETRY_DELAYS[attempt])
      })
      .finally(() => {
        fmAdvancingRef.current = false
      })
    return true
  }, [enqueueFm, playFmItem, refillFm])

  useEffect(() => {
    tryFmContinueRef.current = tryFmContinue
  }, [tryFmContinue])

  /** FM 遇无法播放的曲目时自动跳过；返回 true 表示已接管 */
  const handleFmPlayError = useCallback((): boolean => {
    if (!isHostRef.current) return false
    // 已有续播在途则不接管
    if (fmAdvancingRef.current) return false
    const fm = usePersonalFmStore.getState()
    const state = useMusicStore.getState()
    // 只接管漫游会话内的曲目
    if (fm.activeKey == null || fm.activeKey !== state.currentKey) return false
    const now = Date.now()
    fmSkipTimesRef.current = fmSkipTimesRef.current.filter(
      (ts) => now - ts < 60_000
    )
    if (fmSkipTimesRef.current.length >= 4) {
      // 连续多首无法播放则停止跳过
      cancelFmRetry()
      usePersonalFmStore.getState().deactivate()
      message.error(t('连续多首漫游歌曲无法播放，已停止自动续播'))
      return true
    }
    const skipped = usePersonalFmStore.getState().current
    // 无候选则不消耗跳过额度
    if (!tryFmContinueRef.current()) return false
    fmSkipTimesRef.current.push(now)
    message.info(
      t('「{{value}}」无法播放，已自动跳过', {
        value: skipped?.name ?? t('当前歌曲'),
      })
    )
    return true
  }, [cancelFmRetry])

  useEffect(() => {
    // 到期前主动续签；失败交回 handleFmPlayError 做分级自愈
    const renewal = createBilibiliAudioRenewal({
      audioRef,
      roomIdRef,
      socketRef,
      isHostRef,
      playSource,
      resolve: resolveBiliAudio,
      broadcast: broadcastSyncState,
      onFailure: (error, exhausted) => {
        console.warn(
          '[useListenTogether] Bilibili source renewal failed:',
          error
        )
        if (exhausted)
          message.error(t('音频加载失败，请稍后重试或切换其他曲目'))
      },
    })
    audioErrorHandlerRef.current = () =>
      renewal.recover(true) || handleFmPlayError()
    const audio = audioRef.current
    const checkDeadline = () => renewal.checkDeadline()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') checkDeadline()
    }
    const onTeardown = () => {
      renewal.cancel()
    }
    const timer = setInterval(checkDeadline, 10_000)
    audio?.addEventListener('timeupdate', checkDeadline)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener(ROOM_MEDIA_TEARDOWN_EVENT, onTeardown)
    return () => {
      renewal.dispose()
      audioErrorHandlerRef.current = null
      clearInterval(timer)
      audio?.removeEventListener('timeupdate', checkDeadline)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener(ROOM_MEDIA_TEARDOWN_EVENT, onTeardown)
    }
  }, [
    handleFmPlayError,
    audioRef,
    playSource,
    broadcastSyncState,
    currentKey,
    roomId,
  ])

  const playFmSong = useCallback(
    async (song: NcmSong) => {
      const targetRoom = roomIdRef.current
      if (!isHostRef.current || !targetRoom)
        throw new Error(t('私人漫游由房主控制'))
      const request = ++fmPlayRequestRef.current
      usePersonalFmStore.getState().invalidate()
      const generation = usePersonalFmStore.getState().generation
      await enqueueFm(song, targetRoom)
      if (
        request !== fmPlayRequestRef.current ||
        roomIdRef.current !== targetRoom ||
        !isHostRef.current ||
        usePersonalFmStore.getState().generation !== generation
      )
        return false
      usePersonalFmStore.getState().activate(targetRoom, song)
      playFmItem(song, targetRoom)
      if (usePersonalFmStore.getState().pool.length < 2)
        void refillFm().catch(() => {})
      return true
    },
    [enqueueFm, playFmItem, refillFm]
  )

  /** 队列末尾的 B站 推荐续播：拉前 3 条入队并续播第一条，失败则回落 switchSong('next') */
  const handleBiliContinue = useCallback(async (): Promise<void> => {
    const currentSocket = socketRef.current
    const currentRoomId = roomIdRef.current
    const state = useMusicStore.getState()
    // 活动队列优先，房间队列兜底，本地插播再兜底
    const current = state.currentKey
      ? (activeQueueOf(state).find(
          (q) => musicItemKey(q) === state.currentKey
        ) ??
        state.queue.find((q) => musicItemKey(q) === state.currentKey) ??
        state.biliItem)
      : state.biliItem
    if (!currentSocket || !currentRoomId || !current?.biliBvid) {
      switchSong('next')
      return
    }
    let fresh: BiliRelatedItem[]
    try {
      fresh = await fetchBiliRecs(current.biliBvid)
    } catch (err) {
      console.error('[useListenTogether] 推荐续播拉取 B站 推荐失败:', err)
      fresh = []
    }
    if (fresh.length === 0) {
      switchSong('next')
      return
    }
    // 倒序入队使最终顺序与推荐一致；首条载荷复用以免重复解析
    const firstPayload = await biliRecToUpsertItem(fresh[0])
    let added = 0
    for (const r of [...fresh].reverse()) {
      const payload =
        r === fresh[0] ? firstPayload : await biliRecToUpsertItem(r)
      const ok = await new Promise<boolean>((resolve) => {
        currentSocket.emit(
          'music:queue-upsert',
          {
            roomId: currentRoomId,
            item: payload,
            afterCurrent: true,
          },
          (res: { success?: boolean }) => resolve(res?.success !== false)
        )
      })
      if (ok) added++
    }
    if (added === 0) {
      switchSong('next')
      return
    }
    useMusicStore.getState().markBiliRecommended(fresh.map(biliRecKey))
    // 续播第一条推荐，key 与入队条目一致
    const first = fresh[0]
    const item: MusicQueueItem = {
      id: -1,
      roomId: '',
      songId: 0,
      name: firstPayload.name,
      artist: firstPayload.artist,
      album: firstPayload.album,
      cover: firstPayload.cover,
      durationMs: firstPayload.durationMs,
      vip: false,
      order: 0,
      addedBy: '',
      biliBvid: firstPayload.biliBvid,
      biliCid: firstPayload.biliCid,
    }
    loadAndPlaySong(item, 0, true)
    if (isHostRef.current) {
      broadcastSyncState({
        keyOverride: biliRecKey(first),
        isPlaying: true,
        positionSec: 0,
      })
    }
    message.info(t('已自动播放相关推荐：{{name}}', { name: firstPayload.name }))
  }, [switchSong, loadAndPlaySong, broadcastSyncState])

  /** 顺序模式到末尾且开启自动连播时触发 B站 推荐续播，返回是否已触发 */
  const tryBiliContinueOnNext = useCallback((): boolean => {
    const state = useMusicStore.getState()
    // 条目解析与 handleBiliContinue 同源
    const current = state.currentKey
      ? (activeQueueOf(state).find(
          (q) => musicItemKey(q) === state.currentKey
        ) ??
        state.queue.find((q) => musicItemKey(q) === state.currentKey) ??
        state.biliItem)
      : state.biliItem
    if (
      state.playMode !== 'order' ||
      !current?.biliBvid ||
      !useMusicSettingsStore.getState().biliAutoContinue
    ) {
      return false
    }
    void handleBiliContinue()
    return true
  }, [handleBiliContinue])

  /** 拥有直接控制权的判定（房主或房主离线时的观众） */
  const hasControl = useCallback(
    () => isHostRef.current || useMusicStore.getState().hostOffline,
    []
  )

  /** 播放/暂停切换（房主或房主离线时直接生效；房主额外广播） */
  const togglePlay = useCallback(() => {
    if (!hasControl()) return
    if (useMusicStore.getState().currentKey == null) return
    if (fmAdvancingRef.current) usePersonalFmStore.getState().invalidate()
    // 手动播放/暂停取消排队的漫游续播
    cancelFmRetry()
    const audio = getAudio()
    const wantPlay = audio.paused
    if (wantPlay) {
      // 手动点击重置自愈计数
      streamRecoverAttemptsRef.current = 0
      // 无可用源或已 error 时 play() 必被拒，需换源重载
      if (!audio.currentSrc || audio.error != null) {
        if (recoverPlayback(audio.error?.code)) return
      }
      // 后台触发的 play 也可能被自动播放策略拒绝，走重试
      playAudioWithRetry(
        audio,
        () => {
          message.error(t('播放失败，请重试'))
        },
        () => recoverPlayback(audio.error?.code)
      )
    } else {
      audio.pause()
    }
    if (isHostRef.current) {
      broadcastSyncState({
        isPlaying: wantPlay,
        positionSec: audio.currentTime,
      })
    }
  }, [getAudio, broadcastSyncState, hasControl, cancelFmRetry, recoverPlayback])

  /** 下一首：顺序模式到末尾不回绕，仅提示无下一首 */
  const next = useCallback(() => {
    if (!hasControl()) return
    if (tryFmContinue()) return
    const state = useMusicStore.getState()
    // 单曲队列按末尾处理，避免自身重播绕过末尾判定
    const active = activeQueueOf(state)
    const singleSelf =
      state.playMode !== 'shuffle' &&
      state.currentKey != null &&
      active.length === 1 &&
      musicItemKey(active[0]) === state.currentKey
    if (singleSelf) {
      if (state.playMode === 'order') {
        if (!tryBiliContinueOnNext()) {
          message.info(t('队列中无下一首'))
        }
      } else {
        switchSong('next')
      }
      return
    }
    if (!switchSong('next')) {
      // 队列末尾走推荐续播
      if (!tryBiliContinueOnNext()) {
        const { playMode } = useMusicStore.getState()
        if (playMode === 'order') {
          message.info(t('队列中无下一首'))
        }
      }
    }
  }, [switchSong, hasControl, tryBiliContinueOnNext, tryFmContinue])

  /** 上一首（按播放模式计算目标） */
  const prev = useCallback(() => {
    if (!hasControl()) return
    switchSong('prev')
  }, [switchSong, hasControl])

  /** 跳转到指定进度（秒） */
  const seek = useCallback(
    (sec: number) => {
      if (!hasControl()) return
      const audio = getAudio()
      const target = Math.max(0, Number.isFinite(sec) ? sec : 0)
      try {
        audio.currentTime = target
      } catch {
        // ignore：元数据未就绪
      }
      if (isHostRef.current) {
        broadcastSyncState({ positionSec: target })
      }
    },
    [getAudio, broadcastSyncState, hasControl]
  )

  /** 切换播放模式（房主切换并广播；洗牌序列标记待重建） */
  const setPlayMode = useCallback(
    (mode: PlayMode) => {
      if (!hasControl()) return
      useMusicStore.getState().setPlayMode(mode)
      resetShuffle()
      if (isHostRef.current) {
        broadcastSyncState({ playMode: mode })
      }
    },
    [broadcastSyncState, hasControl, resetShuffle]
  )

  /** 播放指定队列条目（房主点击队列/FM 切歌；条目可不带 id/order，仅要求可定位来源） */
  const playSong = useCallback(
    (item: MusicQueueItem) => {
      if (!hasControl()) return
      fmPlayRequestRef.current++
      usePersonalFmStore.getState().deactivate()
      loadAndPlaySong(item, 0, true)
      if (isHostRef.current) {
        broadcastSyncState({
          keyOverride: musicItemKey(item),
          isPlaying: true,
          positionSec: 0,
        })
      }
    },
    [loadAndPlaySong, broadcastSyncState, hasControl]
  )

  /** 设置本地播放音量（0-1，持久化 localStorage；仅本地生效不参与同步） */
  const setVolume = useCallback(
    (value: number) => {
      const clamped = Math.min(
        1,
        Math.max(0, Number.isFinite(value) ? value : 0)
      )
      volumeAdjustedRef.current = true
      userVolumeRef.current = clamped
      getAudio()
      // 元素写入音量 × 增益，UI 与持久化存用户音量
      applyOutputVolume()
      setVolumeState(clamped)
      try {
        localStorage.setItem(VOLUME_STORAGE_KEY, String(clamped))
      } catch {
        // ignore：隐私模式等场景写入失败可忽略
      }
    },
    [getAudio, applyOutputVolume]
  )

  /** 播放 B站 音频：解析后本地插播，不入队不同步；CLI 在线时取 DASH 音轨 */
  const playBiliSong = useCallback(
    async (item: MusicQueueItem) => {
      fmPlayRequestRef.current++
      usePersonalFmStore.getState().deactivate()
      if (!isBiliItem(item) || !item.biliBvid) return
      const notice = useMusicStore.getState().setSyncNotice
      notice(t('正在解析 B站 视频音频…'))
      try {
        const { durationMs } = await resolveBiliAudio(item)
        const enriched: MusicQueueItem = { ...item, durationMs }
        // 本地插播不入队列
        useMusicStore.getState().setBiliItem(enriched)
        loadAndPlaySong(enriched, 0, true)
        notice(null)
      } catch (err) {
        notice(null)
        message.error(
          err instanceof Error ? err.message : t('B站 音频解析失败')
        )
      }
    },
    [loadAndPlaySong]
  )

  /** 观众：向房主申请控制（房主在线且自己无直接控制权时） */
  const requestControl = useCallback(
    (
      action: MusicControlRequest['action'],
      positionSec?: number,
      item?: MusicControlRequest['item']
    ) => {
      const currentSocket = socketRef.current
      const currentRoomId = roomIdRef.current
      if (!currentSocket || !currentRoomId) return
      if (hasControl()) return
      currentSocket.emit(MUSIC_EVENT.CONTROL_REQUEST, {
        roomId: currentRoomId,
        action,
        positionSec,
        item,
        from: currentSocket.id ?? '',
        username: usernameRef.current,
      })
      // 观众端即时反馈，应答到达后覆盖
      useMusicStore
        .getState()
        .setSyncNotice(
          t('已向房主申请{{value}}', { value: t(CONTROL_ACTION_TEXT[action]) })
        )
    },
    [hasControl]
  )

  /** 房主：执行审批通过的动作（房主是同步源，执行后广播使全房间对齐） */
  const executeHostAction = useCallback(
    (
      action: MusicControlRequest['action'],
      positionSec?: number,
      item?: MusicControlRequest['item']
    ) => {
      const audio = getAudio()
      switch (action) {
        case 'pause':
          // 暂停时取消排队的漫游续播
          cancelFmRetry()
          audio.pause()
          broadcastSyncState({
            isPlaying: false,
            positionSec: audio.currentTime,
          })
          break
        case 'play':
          if (useMusicStore.getState().currentKey == null) return
          playAudioWithRetry(audio)
          broadcastSyncState({
            isPlaying: true,
            positionSec: audio.currentTime,
          })
          break
        case 'next':
          // 与房主本地点下一首同一逻辑
          next()
          break
        case 'prev':
          switchSong('prev')
          break
        case 'seek':
          seek(positionSec ?? audio.currentTime)
          break
        case 'playItem': {
          // 按 key 匹配房间队列的完整条目
          if (!item) break
          const targetKey = musicItemKey(item as MusicQueueItem)
          const matched = useMusicStore
            .getState()
            .queue.find((q) => musicItemKey(q) === targetKey)
          if (matched) playSong(matched)
          break
        }
      }
    },
    [
      getAudio,
      switchSong,
      broadcastSyncState,
      seek,
      playSong,
      next,
      cancelFmRetry,
    ]
  )

  /** 观众执行审批通过的动作；随机序列差异由房主广播校正 */
  const executeLocalAction = useCallback(
    (action: MusicControlRequest['action'], positionSec?: number) => {
      const audio = getAudio()
      switch (action) {
        case 'play':
          playAudioWithRetry(audio)
          break
        case 'pause':
          audio.pause()
          break
        case 'next':
          switchSong('next')
          break
        case 'prev':
          switchSong('prev')
          break
        case 'seek':
          // 仅在显式携带进度时 seek，避免误跳 0
          if (positionSec == null) break
          try {
            audio.currentTime = Math.max(0, positionSec)
          } catch {
            // ignore：元数据未就绪
          }
          break
      }
    },
    [getAudio, switchSong]
  )

  /** 房主：通过当前观众申请（执行动作 + 定向应答申请者 + 清除提示） */
  const approveControl = useCallback(() => {
    const request = pendingControlRef.current
    pendingControlRef.current = null
    useMusicStore.getState().setSyncNotice(null)
    if (!request) return
    executeHostAction(request.action, request.positionSec, request.item)
    socketRef.current?.emit(MUSIC_EVENT.CONTROL_RESPONSE, {
      roomId: roomIdRef.current,
      approved: true,
      action: request.action,
      from: request.from,
    })
  }, [executeHostAction])

  /** 房主：拒绝当前观众申请（定向应答申请者 + 清除提示） */
  const rejectControl = useCallback(() => {
    const request = pendingControlRef.current
    pendingControlRef.current = null
    useMusicStore.getState().setSyncNotice(null)
    if (!request) return
    socketRef.current?.emit(MUSIC_EVENT.CONTROL_RESPONSE, {
      roomId: roomIdRef.current,
      approved: false,
      action: request.action,
      from: request.from,
    })
  }, [])

  /**
   * 应用同步状态：曲目变化换源、isPlaying 对齐、进度差 >2s 才 seek
   * options.compensate=false（服务器权威路径）直接用 positionSec；true（旧路径）补偿传输延迟
   */
  const applyViewerSync = useCallback(
    (payload: MusicSyncState, options?: { compensate?: boolean }) => {
      const store = useMusicStore.getState()
      const audio = getAudio()
      // 权威曲目 key：trackKey 优先（B站 曲目也同步），回退 trackSongId
      const trackKey = syncKeyOf(payload)
      // 本地 B站 插播试听不被房主心跳拉回；队列 B站 条目仍正常跟随
      const localBiliItemKey =
        store.biliItem != null ? musicItemKey(store.biliItem) : null
      const viewerSyncBlocked =
        store.currentKey?.startsWith('bili:') === true &&
        store.currentKey === localBiliItemKey &&
        !(
          trackKey != null &&
          trackKey.startsWith('bili:') &&
          store.queue.some((q) => musicItemKey(q) === trackKey)
        )
      if (viewerSyncBlocked) return
      const targetPositionSec =
        options?.compensate === false
          ? payload.positionSec
          : compensatePositionSec(payload)

      // 1. 曲目变化：换源加载
      if (trackKey !== store.currentKey) {
        if (trackKey == null) {
          audio.pause()
          store.setCurrentKey(null)
          return
        }
        const item = store.queue.find((q) => musicItemKey(q) === trackKey)
        if (!item) {
          // 队列尚未含该曲目，等下一次心跳
          return
        }
        loadAndPlaySong(item, targetPositionSec, payload.isPlaying)
        if (store.playMode !== payload.playMode) {
          store.setPlayMode(payload.playMode)
        }
        // 换曲后发同步回执；同曲对齐不重复发送
        if (!isHostRef.current) {
          socketRef.current?.emit(MUSIC_EVENT.SYNC_ACK, {
            roomId: roomIdRef.current,
          })
        }
        return
      }

      // 2. 播放状态对齐
      if (store.isPlaying !== payload.isPlaying) {
        if (payload.isPlaying) {
          // 后台恢复播放可能被拒，走重试
          playAudioWithRetry(audio)
        } else {
          audio.pause()
        }
      }

      if (
        needsMusicAlign(
          audio.currentTime,
          targetPositionSec,
          SYNC_ALIGN_THRESHOLD_SEC
        )
      ) {
        try {
          audio.currentTime = targetPositionSec
        } catch {
          // ignore：元数据未就绪
        }
      }

      if (store.playMode !== payload.playMode) {
        store.setPlayMode(payload.playMode)
      }
    },
    [getAudio, loadAndPlaySong]
  )

  /** 自动推荐：拉前 3 条相关推荐，房管直接入队、观众走申请；返回条数 */
  const addBiliRecommendations = useCallback(
    async (canManage: boolean): Promise<number> => {
      const currentSocket = socketRef.current
      const currentRoomId = roomIdRef.current
      if (!currentSocket || !currentRoomId) {
        message.error(t('未连接房间'))
        return 0
      }
      const store = useMusicStore.getState()
      // 当前播放条目：房间队列匹配优先，本地插播条目兜底
      const current = store.currentKey
        ? (store.queue.find((q) => musicItemKey(q) === store.currentKey) ??
          store.biliItem)
        : store.biliItem
      if (!current?.biliBvid) {
        message.info(t('当前播放的不是 B站 视频，无法获取推荐'))
        return 0
      }
      let fresh: BiliRelatedItem[]
      try {
        fresh = await fetchBiliRecs(current.biliBvid)
      } catch {
        message.error(t('获取 B站 推荐失败'))
        return 0
      }
      if (fresh.length === 0) {
        message.info(t('B站 未返回可加入的相关推荐（推荐均已在使用中）'))
        return 0
      }
      if (canManage || isHostRef.current) {
        // 倒序入队使最终顺序与推荐一致
        let added = 0
        for (const r of [...fresh].reverse()) {
          const payload = await biliRecToUpsertItem(r)
          const ok = await new Promise<boolean>((resolve) => {
            currentSocket.emit(
              'music:queue-upsert',
              {
                roomId: currentRoomId,
                item: payload,
                afterCurrent: true,
              },
              (res: { success?: boolean }) => resolve(res?.success !== false)
            )
          })
          if (ok) added++
        }
        if (added > 0) {
          useMusicStore.getState().markBiliRecommended(fresh.map(biliRecKey))
          message.success(
            t('已将 {{added}} 首推荐歌曲加入当前播放之后', { added })
          )
        } else {
          message.error(
            t('B站 推荐加入播放列表失败（需重启后端以启用新队列字段）')
          )
        }
        return added
      }
      // 观众倒序申请；结果经 control-response 回执
      for (const r of [...fresh].reverse()) {
        const payload = await biliRecToUpsertItem(r)
        currentSocket.emit(
          'music:control-request',
          {
            roomId: currentRoomId,
            action: 'addQueue' as const,
            item: payload,
            afterCurrent: true,
          },
          (res: { success?: boolean; message?: string }) => {
            if (res && res.success === false) {
              message.error(res.message || t('推荐歌曲申请失败'))
            }
          }
        )
      }
      message.info(
        t('已申请加入 {{length}} 首推荐歌曲，等待房主确认', {
          length: fresh.length,
        })
      )
      return fresh.length
    },
    []
  )

  /** 曲目自然播完：按播放模式切歌（仅房主或房主离线时推进） */
  const handleEnded = useCallback(() => {
    const { playMode, hostOffline } = useMusicStore.getState()
    // 房主在线时观众不自行推进
    if (!isHostRef.current && !hostOffline) return
    const audio = getAudio()
    if (playMode === 'repeat-one') {
      // 单曲循环：回到开头重播
      try {
        audio.currentTime = 0
      } catch {
        // ignore
      }
      playAudioWithRetry(audio)
      if (isHostRef.current) {
        broadcastSyncState({ positionSec: 0, isPlaying: true })
      }
      return
    }
    if (tryFmContinue()) return
    if (playMode === 'order') {
      // 顺序模式末尾不回绕，先走 B站 推荐续播；单曲队列的末尾判定须先于 switchSong
      const state = useMusicStore.getState()
      const active = activeQueueOf(state)
      const singleSelf =
        state.currentKey != null &&
        active.length === 1 &&
        musicItemKey(active[0]) === state.currentKey
      if (singleSelf) {
        if (!tryBiliContinueOnNext()) switchSong('next')
        return
      }
      if (!switchSong('next')) {
        tryBiliContinueOnNext()
      }
      return
    }
    switchSong('next')
  }, [
    getAudio,
    switchSong,
    broadcastSyncState,
    tryBiliContinueOnNext,
    tryFmContinue,
  ])

  // 同步 ended 处理器最新实现
  useEffect(() => {
    endedHandlerRef.current = () => handleEnded()
  }, [handleEnded])

  // 房主每 2s 广播心跳（附 clientTs），服务器合并进基线后外推给观众
  // 后台标签页 timer 被节流，回前台立即补发以加速基线收敛
  useEffect(() => {
    if (!socket || !roomId || !isHost) return
    const emitHeartbeat = () => {
      const payload = buildSyncPayload()
      socket.emit(MUSIC_EVENT.HOST_HEARTBEAT, {
        roomId,
        clientTs: Date.now(),
        ...payload,
      })
    }
    const timer = setInterval(emitHeartbeat, HOST_HEARTBEAT_INTERVAL_MS)
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') emitHeartbeat()
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [socket, roomId, isHost, buildSyncPayload])

  // 服务器心跳是进度唯一权威路径，positionSec 已外推到当前时刻，直接应用
  // hostOffline 期间忽略；lastServerHeartbeatAtRef 供房主心跳 fallback 判定
  useEffect(() => {
    if (!socket || !roomId || isHost) return
    const handleServerHeartbeat = (payload: MusicSyncHeartbeatPayload) => {
      if (!payload || payload.source !== 'server' || !payload.state) return
      // 仅接受当前房间的事件
      if (payload.roomId && payload.roomId !== roomIdRef.current) return
      lastServerHeartbeatAtRef.current = Date.now()
      // 先按 hostOnline 校正离线标记，再执行 hostOffline 早退守卫
      const store = useMusicStore.getState()
      if (payload.hostOnline === false && !store.hostOffline) {
        store.setHostOffline(true)
        store.setSyncNotice(t('房主已断开连接，可自主控制播放'))
      } else if (payload.hostOnline === true && store.hostOffline) {
        useMusicStore.getState().setHostOffline(false)
      }
      if (useMusicStore.getState().hostOffline) return
      applyViewerSync(payload.state, { compensate: false })
    }
    socket.on(MUSIC_EVENT.SYNC_HEARTBEAT, handleServerHeartbeat)
    return () => {
      socket.off(MUSIC_EVENT.SYNC_HEARTBEAT, handleServerHeartbeat)
    }
  }, [socket, roomId, isHost, applyViewerSync])

  // 每 10s 上报本地状态自检；分歧超过 ±10s 时由 ack 下发权威状态
  useEffect(() => {
    if (!socket || !roomId || isHost) return
    let checkInFlight = false
    const timer = setInterval(() => {
      // 在途、断连、自主控制、音频未就绪时跳过
      if (checkInFlight) return
      const currentSocket = socketRef.current
      const currentRoomId = roomIdRef.current
      if (!currentSocket || !currentRoomId) return
      if (useMusicStore.getState().hostOffline) return
      const audio = audioRef.current
      if (!audio || !audio.currentSrc || audio.seeking) return
      // 本地 B站 插播不参与自检
      const store = useMusicStore.getState()
      const localBiliItemKey =
        store.biliItem != null ? musicItemKey(store.biliItem) : null
      if (
        store.currentKey?.startsWith('bili:') === true &&
        store.currentKey === localBiliItemKey
      ) {
        return
      }

      checkInFlight = true
      currentSocket.emit(
        MUSIC_EVENT.CHECK_STATUS,
        {
          roomId: currentRoomId,
          positionSec: audio.currentTime,
          isPlaying: !audio.paused,
          clientTs: Date.now(),
        },
        (response: {
          success?: boolean
          data?: MusicCheckStatusAckData | null
        }) => {
          checkInFlight = false
          if (!response?.success || !response.data?.needsSync) return
          const state = response.data.state
          if (!state) return
          // 应用前再校验自主控制状态
          if (useMusicStore.getState().hostOffline) return
          applyViewerSync(state, { compensate: false })
        }
      )
    }, MUSIC_CHECK_STATUS_INTERVAL_MS)
    return () => {
      clearInterval(timer)
    }
  }, [socket, roomId, isHost, applyViewerSync, audioRef])

  // 房主离线由服务器事件驱动：host-disconnected 进入自主控制，sharer-ready 恢复跟随
  useEffect(() => {
    if (!socket || !roomId || isHost) return
    const handleHostDisconnected = () => {
      const store = useMusicStore.getState()
      if (!store.hostOffline) {
        store.setHostOffline(true)
        store.setSyncNotice(t('房主已断开连接，可自主控制播放'))
      }
    }
    const handleSharerReady = () => {
      const store = useMusicStore.getState()
      if (store.hostOffline) {
        store.setHostOffline(false)
        store.setSyncNotice(t('房主已恢复，继续跟随播放'))
      }
    }
    socket.on(MUSIC_EVENT.HOST_DISCONNECTED, handleHostDisconnected)
    socket.on(MUSIC_EVENT.SHARER_READY, handleSharerReady)
    return () => {
      socket.off(MUSIC_EVENT.HOST_DISCONNECTED, handleHostDisconnected)
      socket.off(MUSIC_EVENT.SHARER_READY, handleSharerReady)
    }
  }, [socket, roomId, isHost])

  // 加入房间时拉队列与同步状态；get-state 可能早于加入完成，ack 失败按退避重试
  useEffect(() => {
    if (!socket || !roomId) return
    let disposed = false
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let retryDelay = 500
    const clearRetry = () => {
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
    }
    const requestGetState = () => {
      socket.emit(
        MUSIC_EVENT.GET_STATE,
        { roomId },
        (res: GetStateResponse) => {
          if (disposed) return
          if (!res?.success) {
            clearRetry()
            retryTimer = setTimeout(() => {
              retryDelay = Math.min(retryDelay * 2, 3000)
              requestGetState()
            }, retryDelay)
            return
          }
          clearRetry()
          retryDelay = 500
          if (Array.isArray(res.queue)) {
            useMusicStore.getState().setQueue(res.queue)
            // 队列变化使洗牌序列失效
            resetShuffle()
          }
          // hostOnline=false 时观众直接进入自主控制
          if (!isHostRef.current && res.hostOnline === false) {
            const store = useMusicStore.getState()
            if (!store.hostOffline) {
              store.setHostOffline(true)
              store.setSyncNotice(t('房主不在线，可自主控制播放'))
            }
          } else if (!isHostRef.current && res.hostOnline === true) {
            if (useMusicStore.getState().hostOffline) {
              useMusicStore.getState().setHostOffline(false)
            }
          }
          if (res.syncState) {
            // syncState 已是服务器权威状态，直接使用不做本地补偿
            applyViewerSync(res.syncState, { compensate: false })
          }
        }
      )
    }
    requestGetState()

    const handleConnect = () => {
      // 重连后重发，get-state 幂等
      clearRetry()
      requestGetState()
    }
    socket.on('connect', handleConnect)
    return () => {
      disposed = true
      clearRetry()
      socket.off('connect', handleConnect)
    }
  }, [socket, roomId, applyViewerSync, resetShuffle])

  // Socket 事件监听：观众同步 / 队列变更 / 控制申请与应答
  useEffect(() => {
    if (!socket || !roomId) return

    // 观众：房主广播的同步状态
    const handleSyncState = (payload: MusicSyncState & { roomId?: string }) => {
      if (!payload || isHostRef.current) return
      // 仅接受当前房间的事件
      if (payload.roomId && payload.roomId !== roomIdRef.current) return
      applyViewerSync(payload)
    }

    // 房主心跳仅作 fallback：服务器心跳失联超过阈值时才消费
    const handleHostHeartbeat = (
      payload: MusicSyncState & { roomId?: string }
    ) => {
      if (!payload || isHostRef.current) return
      if (payload.roomId && payload.roomId !== roomIdRef.current) return
      const serverHeartbeatFresh =
        Date.now() - lastServerHeartbeatAtRef.current <=
        SERVER_HEARTBEAT_STALE_MS
      if (serverHeartbeatFresh) return
      const store = useMusicStore.getState()
      if (store.hostOffline) {
        store.setHostOffline(false)
      }
      applyViewerSync(payload, { compensate: true })
    }

    // 队列变更（后端广播完整队列）
    const handleQueueChanged = (payload: {
      items?: MusicQueueItem[]
      roomId?: string
    }) => {
      if (!payload || !Array.isArray(payload.items)) return
      if (payload.roomId && payload.roomId !== roomIdRef.current) return
      const store = useMusicStore.getState()
      const prevQueue = store.queue
      store.setQueue(payload.items)
      // 队列变化使洗牌序列失效
      resetShuffle()
      // 队列清空时立即停声并广播空 trackKey；本地插播不受影响
      if (
        payload.items.length === 0 &&
        store.currentKey != null &&
        prevQueue.some((q) => musicItemKey(q) === store.currentKey)
      ) {
        const audio = getAudio()
        audio.pause()
        try {
          audio.currentTime = 0
        } catch {
          // ignore
        }
        store.setCurrentKey(null)
        broadcastSyncState({
          keyOverride: null,
          isPlaying: false,
          positionSec: 0,
        })
      }
    }

    // 控制申请；addQueue 不走审批，按「自动通过」直接入队或拒绝
    const handleControlRequest = (
      payload: MusicControlRequest & { roomId?: string }
    ) => {
      if (!payload || !isHostRef.current) return
      if (payload.roomId && payload.roomId !== roomIdRef.current) return
      const action = payload.action
      if (action === 'addQueue') {
        if (!payload.from || !payload.item) return
        const autoApprove = useRoomStore.getState().autoApproveRequests
        if (!autoApprove) {
          socketRef.current?.emit(MUSIC_EVENT.CONTROL_RESPONSE, {
            roomId: roomIdRef.current,
            approved: false,
            action: 'addQueue',
            from: payload.from,
          })
          return
        }
        socketRef.current?.emit(
          'music:queue-upsert',
          {
            roomId: roomIdRef.current,
            item: payload.item,
            afterCurrent: payload.afterCurrent === true,
          },
          (res: { success?: boolean }) => {
            socketRef.current?.emit(MUSIC_EVENT.CONTROL_RESPONSE, {
              roomId: roomIdRef.current,
              approved: res?.success !== false,
              action: 'addQueue',
              from: payload.from,
            })
          }
        )
        return
      }
      // playItem：自动通过时按 key 匹配队列后切歌，否则走审批
      if (action === 'playItem') {
        if (!payload.from || !payload.item) return
        if (useRoomStore.getState().autoApproveRequests) {
          const targetKey = musicItemKey(payload.item as MusicQueueItem)
          const matched = useMusicStore
            .getState()
            .queue.find((q) => musicItemKey(q) === targetKey)
          socketRef.current?.emit(MUSIC_EVENT.CONTROL_RESPONSE, {
            roomId: roomIdRef.current,
            approved: Boolean(matched),
            action: 'playItem',
            from: payload.from,
          })
          if (matched) playSong(matched)
          return
        }
        pendingControlRef.current = {
          action: 'playItem',
          from: payload.from,
          username: payload.username,
          item: payload.item,
        }
        const who = payload.username || t('观众')
        useMusicStore.getState().setSyncNotice(
          t('{{who}} 申请{{playItem}}', {
            who,
            playItem: t(CONTROL_ACTION_TEXT.playItem),
          }),
          'approval'
        )
        return
      }
      // 其余动作：自动通过时直接执行，否则走审批
      if (
        action !== 'pause' &&
        action !== 'play' &&
        action !== 'next' &&
        action !== 'prev' &&
        action !== 'seek'
      ) {
        return
      }
      if (!payload.from) return
      if (action === 'seek' && payload.positionSec == null) return
      if (useRoomStore.getState().autoApproveRequests) {
        executeHostAction(action, payload.positionSec)
        socketRef.current?.emit(MUSIC_EVENT.CONTROL_RESPONSE, {
          roomId: roomIdRef.current,
          approved: true,
          action,
          from: payload.from,
        })
        return
      }
      pendingControlRef.current = {
        action,
        from: payload.from,
        username: payload.username,
        ...(action === 'seek' ? { positionSec: payload.positionSec } : {}),
      }
      const who = payload.username || t('观众')
      useMusicStore.getState().setSyncNotice(
        t('{{who}} 申请{{value}}', {
          who,
          value: t(CONTROL_ACTION_TEXT[action]),
        }),
        'approval'
      )
    }

    const handleControlResponse = (
      payload: MusicControlResponse & { roomId?: string }
    ) => {
      if (!payload || isHostRef.current) return
      // 仅处理发给自己的应答
      if (payload.from && socket.id && payload.from !== socket.id) return
      const action = payload.action
      if (
        action !== 'pause' &&
        action !== 'play' &&
        action !== 'next' &&
        action !== 'prev' &&
        action !== 'addQueue' &&
        action !== 'seek' &&
        action !== 'playItem'
      ) {
        return
      }
      if (action === 'playItem') {
        // 换源由房主广播驱动，应答仅更新提示
        useMusicStore.getState().setSyncNotice(
          payload.approved
            ? t('房主已同意{{value}}', {
                value: t(CONTROL_ACTION_TEXT[action]),
              })
            : t('房主已拒绝{{value}}', {
                value: t(CONTROL_ACTION_TEXT[action]),
              })
        )
        return
      }
      if (action === 'addQueue') {
        // 用 message 提示结果，无播放器场景也可见
        if (payload.approved) {
          message.success(t('歌曲已加入播放列表'))
        } else {
          message.error(t('无权限：房主未开启「自动通过」，无法添加到播放列表'))
        }
        useMusicStore
          .getState()
          .setSyncNotice(
            payload.approved
              ? t('歌曲已加入播放列表')
              : t('添加到播放列表被拒绝')
          )
        return
      }
      if (action === 'seek') {
        // 对齐由房主广播驱动，应答不带进度，本地不自行 seek
        useMusicStore
          .getState()
          .setSyncNotice(
            payload.approved
              ? t('房主已同意调节播放进度')
              : t('房主已拒绝调节播放进度')
          )
        return
      }
      if (payload.approved) {
        useMusicStore
          .getState()
          .setSyncNotice(
            t('房主已同意{{value}}', { value: t(CONTROL_ACTION_TEXT[action]) })
          )
        executeLocalAction(action)
      } else {
        useMusicStore
          .getState()
          .setSyncNotice(
            t('房主已拒绝{{value}}', { value: t(CONTROL_ACTION_TEXT[action]) })
          )
      }
    }

    // 观众切歌回执 → 「已同步」提示
    const handleSyncAck = (payload: { roomId?: string; username?: string }) => {
      if (!payload || !isHostRef.current) return
      if (payload.roomId && payload.roomId !== roomIdRef.current) return
      useMusicStore.getState().pushSyncAck(payload.username || t('观众'))
    }

    socket.on(MUSIC_EVENT.SYNC_STATE, handleSyncState)
    socket.on(MUSIC_EVENT.HOST_HEARTBEAT, handleHostHeartbeat)
    socket.on(MUSIC_EVENT.QUEUE_CHANGED, handleQueueChanged)
    socket.on(MUSIC_EVENT.CONTROL_REQUEST, handleControlRequest)
    socket.on(MUSIC_EVENT.CONTROL_RESPONSE, handleControlResponse)
    socket.on(MUSIC_EVENT.SYNC_ACK, handleSyncAck)

    return () => {
      socket.off(MUSIC_EVENT.SYNC_STATE, handleSyncState)
      socket.off(MUSIC_EVENT.HOST_HEARTBEAT, handleHostHeartbeat)
      socket.off(MUSIC_EVENT.QUEUE_CHANGED, handleQueueChanged)
      socket.off(MUSIC_EVENT.CONTROL_REQUEST, handleControlRequest)
      socket.off(MUSIC_EVENT.CONTROL_RESPONSE, handleControlResponse)
      socket.off(MUSIC_EVENT.SYNC_ACK, handleSyncAck)
    }
  }, [
    socket,
    roomId,
    applyViewerSync,
    executeLocalAction,
    executeHostAction,
    playSong,
    getAudio,
    broadcastSyncState,
    resetShuffle,
  ])

  // 卸载时释放音频资源并清理内部状态
  useEffect(() => {
    return () => {
      cancelFmRetry()
      cancelStreamRecover()
      usePersonalFmStore.getState().reset()
      dispose()
      resetShuffle()
      pendingControlRef.current = null
    }
  }, [dispose, resetShuffle, cancelFmRetry, cancelStreamRecover])

  // 房间关闭/断连时停流：音频走后端代理，继续播放会持续消耗上游流量；断线仅暂停保留 src
  useEffect(() => {
    const handleTeardown = (e: Event) => {
      const detail = (e as CustomEvent<RoomMediaTeardownDetail>).detail
      const full = detail?.full ?? true
      fmPlayRequestRef.current++
      cancelFmRetry()
      cancelStreamRecover()
      usePersonalFmStore.getState().deactivate()
      stopAll(full)
    }
    window.addEventListener(ROOM_MEDIA_TEARDOWN_EVENT, handleTeardown)
    return () =>
      window.removeEventListener(ROOM_MEDIA_TEARDOWN_EVENT, handleTeardown)
  }, [stopAll, cancelFmRetry, cancelStreamRecover])

  // 当前曲目：队列匹配优先，本地 B站 插播从 biliItem 取
  const currentSong = useMemo(() => {
    if (currentKey == null) return null
    const inQueue = queue.find((item) => musicItemKey(item) === currentKey)
    if (inQueue) return inQueue
    if (biliItem && musicItemKey(biliItem) === currentKey) return biliItem
    return null
  }, [queue, currentKey, biliItem])

  /** 是否拥有直接控制权（房主或房主离线时的观众） */
  const canControl = isHost || hostOffline

  return {
    togglePlay,
    next,
    prev,
    seek,
    setPlayMode,
    playSong,
    playFmSong,
    playBiliSong,
    addBiliRecommendations,
    requestControl,
    approveControl,
    rejectControl,
    currentSong,
    canControl,
    hostOffline,
    syncNotice,
    syncNoticeKind,
    setSyncNotice,
    volume,
    setVolume,
    getAudio,
  }
}
