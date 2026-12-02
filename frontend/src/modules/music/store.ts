import { create } from 'zustand'
import { musicCoverUrl, portableMusicCoverUrl } from './utils/neteaseImage'
import type { MusicQueueItem, PlayMode, NcmLoginStatus } from './types'
import {
  useMusicSettingsStore,
  normalizeDefaultSourcePage,
} from './store-settings'

/**
 * 一起听模块全局状态
 *
 * queue / currentKey / isPlaying / playMode 是房间同步状态的本地镜像，由 useListenTogether 维护
 * currentKey 是当前曲目的权威标识（ncm:<songId>），currentSongId 为兼容字段
 * positionSec 是 timeupdate 驱动的进度镜像；hostOffline 决定 canControl
 */

/** 主区域页面标识（MusicAppShell 内容区多页切换） */
export type MusicPage =
  'home' | 'fm' | 'cloud' | 'mymusic' | 'search' | 'bilibili' | 'settings'

/** 上次所在主区域页面的持久化 key（刷新/重开应用后恢复原页面） */
const MUSIC_PAGE_STORAGE_KEY = 'zviewer-music-page'

const MUSIC_PAGE_VALUES: readonly MusicPage[] = [
  'home',
  'fm',
  'cloud',
  'mymusic',
  'search',
  'bilibili',
  'settings',
]

/** 「进入一起听默认页」设置 → 主区域页面（网易云=home / 哔哩哔哩=bilibili） */
function defaultMusicPage(): MusicPage {
  return normalizeDefaultSourcePage(
    useMusicSettingsStore.getState().defaultSourcePage
  ) === 'bilibili'
    ? 'bilibili'
    : 'home'
}

/**
 * 恢复上次所在的主区域页面，无记录、非法值或读取失败时用「进入一起听默认页」设置
 */
function loadInitialPage(): MusicPage {
  try {
    const stored = localStorage.getItem(MUSIC_PAGE_STORAGE_KEY)
    if (stored && MUSIC_PAGE_VALUES.includes(stored as MusicPage)) {
      return stored as MusicPage
    }
  } catch {
    // 隐私模式下读取失败，用默认页
  }
  return defaultMusicPage()
}

/** 观众同步回执（房主端左下角「xx 已同步」提示条目） */
export interface MusicSyncAck {
  /** 唯一标识（渲染 key + 过期清理） */
  id: number
  /** 已同步的观众用户名 */
  username: string
  /** 入列时间戳（毫秒，过期清理用） */
  at: number
}

/** 构造队列条目的权威 key：B站 条目 `bili:<bvid>:<cid>`，网易云 `ncm:<songId>` */
export function musicItemKey(item: MusicQueueItem): string {
  if (item.biliBvid) return `bili:${item.biliBvid}:${item.biliCid ?? 0}`
  return `ncm:${item.songId}`
}

/** 从 key 解析来源与标识，无法解析返回 null；siren: 前缀是移除支持前的历史数据，同样返回 null */
export type ParsedMusicKey =
  | { source: 'ncm'; id: string; songId: number }
  | { source: 'bili'; bvid: string; cid: number }

export function parseMusicKey(
  key: string | null | undefined
): ParsedMusicKey | null {
  if (!key) return null
  if (key.startsWith('ncm:')) {
    const songId = Number(key.slice(4))
    if (!Number.isFinite(songId)) return null
    return { source: 'ncm', id: String(songId), songId }
  }
  if (key.startsWith('bili:')) {
    const rest = key.slice(5)
    const sep = rest.lastIndexOf(':')
    if (sep <= 0) return null
    const bvid = rest.slice(0, sep)
    const cid = Number(rest.slice(sep + 1))
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid) || !Number.isFinite(cid)) return null
    return { source: 'bili', bvid, cid }
  }
  return null
}

/**
 * 当前播放来源对应的活动播放列表，两个源的列表相互独立
 * 当前为 B站 曲目取队列中的 B站 条目，否则取非 B站 条目
 */
export function activeQueueOf(state: {
  queue: MusicQueueItem[]
  currentKey: string | null
}): MusicQueueItem[] {
  if (state.currentKey?.startsWith('bili:')) {
    return state.queue.filter((it) => it.biliBvid)
  }
  return state.queue.filter((it) => !it.biliBvid)
}

export interface MusicState {
  /** 房间播放队列（按 order 升序） */
  queue: MusicQueueItem[]
  /** 当前播放曲目的权威 key（`ncm:<songId>`，null 表示未播放） */
  currentKey: string | null
  /** 兼容字段：当前曲目 songId（null 表示未播放） */
  currentSongId: number | null
  /** 是否正在播放（audio 元素事件镜像） */
  isPlaying: boolean
  /** 本地播放进度镜像（秒） */
  positionSec: number
  /** 播放模式 */
  playMode: PlayMode
  /** 房主是否离线（观众端心跳超时判定） */
  hostOffline: boolean
  /** 网易云登录状态 */
  loginStatus: NcmLoginStatus
  /** 播放器左上角提示文字（自动消失逻辑放组件） */
  syncNotice: string | null
  /**
   * 提示类别：approval = 观众控制申请待审批（房主端渲染通过/拒绝按钮）；
   * info = 纯状态提示（解析进度、申请结果回执等，不渲染按钮）。
   * setSyncNotice(null) 时自动重置为 info
   */
  syncNoticeKind: 'info' | 'approval'
  /** 观众同步回执列表（房主端左下角「xx 已同步」，组件负责过期清理） */
  syncAcks: MusicSyncAck[]
  /**
   * B站 视频音频条目（哔哩哔哩页点击播放的「本地插播」虚拟条目）：
   * 不写入房间队列、不经同步，currentKey 匹配时作为 currentSong 供 UI 消费
   */
  biliItem: MusicQueueItem | null
  /**
   * B站 相关推荐自动加入的条目 key 集合（本地记忆，配合队列条目的
   * recommended 字段显示「推荐」tag）
   */
  biliRecommendedKeys: string[]

  /** 主区域当前页面（切页即持久化，刷新后恢复） */
  page: MusicPage
  /** 顶部搜索关键词（搜索框回车写入，搜索页消费） */
  searchKeywords: string
  /** 完整播放器覆盖层（ListenTogetherPanel）开关 */
  playerOverlayOpen: boolean
  /** 完整播放器覆盖层滑出动画进行中（先播 0.5s 滑出再卸载） */
  playerOverlayClosing: boolean
  /** 队列弹窗（MusicQueuePopup）开关 */
  queuePopupOpen: boolean
  /** 网易云扫码登录弹窗开关 */
  loginModalOpen: boolean
  /** 待打开的专辑详情（播放条「查看专辑」跨页跳转目标；我的音乐页消费后置空） */
  pendingAlbumDetail: { id: number; name: string; cover?: string } | null
  /** 跨页跳转到「我的音乐」的详情打开目标（主页卡片：歌单/专辑/歌手/每日推荐） */
  pendingMyDetail: {
    kind: 'playlist' | 'album' | 'artist' | 'rec'
    id: number
    name: string
    cover?: string
  } | null

  /** 覆盖队列（按 order 升序写入） */
  setQueue: (items: MusicQueueItem[]) => void
  /** 设置当前播放曲目 key（同步维护 ncm 兼容字段 currentSongId） */
  setCurrentKey: (key: string | null) => void
  /** 设置播放状态镜像 */
  setPlaying: (playing: boolean) => void
  /** 设置本地进度镜像 */
  setPositionSec: (sec: number) => void
  /** 设置播放模式 */
  setPlayMode: (mode: PlayMode) => void
  /** 设置房主离线标记（观众端） */
  setHostOffline: (offline: boolean) => void
  /** 设置网易云登录状态 */
  setLoginStatus: (status: NcmLoginStatus) => void
  /** 设置播放器提示文字（null 清除；kind 标记是否为待审批申请） */
  setSyncNotice: (notice: string | null, kind?: 'info' | 'approval') => void
  /** 追加一条观众同步回执（房主端；超出上限丢弃最旧的） */
  pushSyncAck: (username: string) => void
  /** 清理过期的同步回执（at 早于 now - ttlMs 的条目） */
  pruneSyncAcks: (ttlMs: number) => void
  /** 设置 B站 本地插播条目（null 清除；切到网易云曲目时保留不冲突） */
  setBiliItem: (item: MusicQueueItem | null) => void
  /** 记录 B站 相关推荐加入的条目 key（去重追加，供「推荐」tag 显示） */
  markBiliRecommended: (keys: string[]) => void
  /** 哔哩哔哩页顶栏搜索关键词（null = 未在搜索，列表回常规 tab 内容） */
  biliSearchKeyword: string | null
  setBiliSearchKeyword: (keyword: string | null) => void
  /** 切换主区域页面 */
  setPage: (page: MusicPage) => void
  /** 设置搜索关键词 */
  setSearchKeywords: (keywords: string) => void
  /** 设置完整播放器覆盖层开关 */
  setPlayerOverlayOpen: (open: boolean) => void
  /** 带滑出动画关闭完整播放器覆盖层（0.5s 后卸载） */
  closePlayerOverlay: () => void
  /** 设置队列弹窗开关 */
  setQueuePopupOpen: (open: boolean) => void
  /** 设置登录弹窗开关 */
  setLoginModalOpen: (open: boolean) => void
  /** 设置待打开的专辑详情（null 清除；写入后应切页到 mymusic 消费） */
  setPendingAlbumDetail: (
    d: { id: number; name: string; cover?: string } | null
  ) => void
  /** 设置跨页详情打开目标（null 清除；写入后应切页到 mymusic 消费） */
  setPendingMyDetail: (
    d: {
      kind: 'playlist' | 'album' | 'artist' | 'rec'
      id: number
      name: string
      cover?: string
    } | null
  ) => void
  /** 重置为初始状态（离开房间时调用） */
  reset: () => void
  /** 仅重置播放状态（queue/当前曲目/进度/播放标志），保留登录态与 UI 状态 */
  resetPlayback: () => void
}

const defaultState = {
  queue: [] as MusicQueueItem[],
  currentKey: null as string | null,
  currentSongId: null as number | null,
  isPlaying: false,
  positionSec: 0,
  playMode: 'order' as PlayMode,
  hostOffline: false,
  loginStatus: { loggedIn: false } as NcmLoginStatus,
  syncNotice: null as string | null,
  syncNoticeKind: 'info' as 'info' | 'approval',
  syncAcks: [] as MusicSyncAck[],
  biliItem: null as MusicQueueItem | null,
  biliRecommendedKeys: [] as string[],
  biliSearchKeyword: null as string | null,
  page: loadInitialPage(),
  searchKeywords: '',
  playerOverlayOpen: false,
  playerOverlayClosing: false,
  queuePopupOpen: false,
  loginModalOpen: false,
  pendingAlbumDetail: null,
  pendingMyDetail: null,
}

export const useMusicStore = create<MusicState>((set) => ({
  ...defaultState,
  setQueue: (items) =>
    set({
      // Keep artwork portable across hosts, viewers and reconnects.
      queue: [...items]
        .sort((a, b) => a.order - b.order)
        .map((it) =>
          it.cover
            ? {
                ...it,
                cover: musicCoverUrl(portableMusicCoverUrl(it.cover), 300),
              }
            : it
        ),
    }),
  setCurrentKey: (key) => {
    const parsed = parseMusicKey(key)
    set({
      currentKey: key,
      currentSongId: parsed && parsed.source === 'ncm' ? parsed.songId : null,
    })
  },
  setPlaying: (playing) => set({ isPlaying: playing }),
  setPositionSec: (sec) => set({ positionSec: Number.isFinite(sec) ? sec : 0 }),
  setPlayMode: (mode) => set({ playMode: mode }),
  setHostOffline: (offline) => set({ hostOffline: offline }),
  setLoginStatus: (status) => set({ loginStatus: status }),
  setSyncNotice: (notice, kind) =>
    set({
      syncNotice: notice,
      // 清除时重置类别，设置时未指定默认为 info
      syncNoticeKind: notice == null ? 'info' : (kind ?? 'info'),
    }),
  pushSyncAck: (username) =>
    set((s) => {
      const next: MusicSyncAck[] = [
        ...s.syncAcks,
        { id: Date.now() + Math.random(), username, at: Date.now() },
      ]
      // 上限 4 条，避免提示区堆叠
      return { syncAcks: next.slice(-4) }
    }),
  pruneSyncAcks: (ttlMs) =>
    set((s) => {
      const cutoff = Date.now() - ttlMs
      const next = s.syncAcks.filter((ack) => ack.at > cutoff)
      return next.length === s.syncAcks.length ? s : { syncAcks: next }
    }),
  setBiliItem: (item) =>
    set({
      biliItem: item
        ? { ...item, cover: portableMusicCoverUrl(item.cover) }
        : null,
    }),
  markBiliRecommended: (keys) =>
    set((s) => {
      const merged = [...s.biliRecommendedKeys]
      for (const k of keys) {
        if (!merged.includes(k)) merged.push(k)
      }
      return merged.length === s.biliRecommendedKeys.length
        ? s
        : { biliRecommendedKeys: merged }
    }),
  setBiliSearchKeyword: (keyword) => set({ biliSearchKeyword: keyword }),
  setPage: (page) => {
    set({ page })
    // 记住当前页面，刷新后由 loadInitialPage 恢复
    try {
      localStorage.setItem(MUSIC_PAGE_STORAGE_KEY, page)
    } catch {
      // 隐私模式下写入失败可忽略
    }
  },
  setSearchKeywords: (keywords) => set({ searchKeywords: keywords }),
  setPlayerOverlayOpen: (open) => set({ playerOverlayOpen: open }),
  /** 带滑出动画关闭完整播放器覆盖层：先标记 closing，0.5s 后真正卸载 */
  closePlayerOverlay: () => {
    set({ playerOverlayClosing: true })
    setTimeout(() => {
      set({ playerOverlayOpen: false, playerOverlayClosing: false })
    }, 500)
  },
  setQueuePopupOpen: (open) => set({ queuePopupOpen: open }),
  setLoginModalOpen: (open) => set({ loginModalOpen: open }),
  setPendingAlbumDetail: (d) => set({ pendingAlbumDetail: d }),
  setPendingMyDetail: (d) => set({ pendingMyDetail: d }),
  /** 重置为初始状态并回到「进入一起听默认页」对应页面 */
  reset: () => set({ ...defaultState, page: defaultMusicPage() }),
  resetPlayback: () =>
    set({
      queue: [],
      currentKey: null,
      currentSongId: null,
      isPlaying: false,
      positionSec: 0,
      playMode: 'order',
      hostOffline: false,
      syncNotice: null,
      syncNoticeKind: 'info',
      syncAcks: [],
      biliItem: null,
      biliRecommendedKeys: [],
    }),
}))
