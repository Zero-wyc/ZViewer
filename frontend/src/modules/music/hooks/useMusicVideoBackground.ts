/**
 * 歌词页视频背景解析：CLI 已连接用用户 Cookie 的高画质 DASH，否则服务器 720P MP4
 * DASH 音频流只作引擎 MSE 合流输入；背景 video 元素始终静音
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import { resolveBilibiliWithOptions } from '@/modules/bilibili/bilibiliApi'
import { resolveBilibiliViaCli } from '@/modules/bilibili/cliApi'
import { getActiveCliProxyUrl } from '@/modules/movie-source/resolver'
import {
  getMusicVideo,
  subscribeMusicVideo,
  type MusicVideoBinding,
} from '../musicVideoStore'
import {
  biliVideoSourceKey,
  getCachedBiliVideoSource,
  setCachedBiliVideoSource,
} from './biliAudioCache'

/** 服务器端解析的默认清晰度：720P（B站 qn=64） */
const DEFAULT_QN = 64

/** 解析完成后的可播放源（与 PlayerSource 的最小字段集对齐） */
export interface MusicVideoSource {
  url: string
  audioUrl?: string
  format?: 'mp4' | 'dash'
  videoCodec?: string
  audioCodec?: string
  /** 视频时长（秒）：DASH 容器 mvhd 时长为 0，须显式传入供引擎写 MPD duration */
  duration?: number
}

export type MusicVideoBgStatus =
  | 'idle' // 当前歌曲无关联视频
  | 'loading' // 解析中（背景暂用封面模糊兜底）
  | 'ready' // 解析成功，source 可用
  | 'error' // 解析失败（静默降级为封面背景）

export interface MusicVideoBackgroundState {
  status: MusicVideoBgStatus
  source: MusicVideoSource | null
  binding: MusicVideoBinding | null
  /** 实际生效的解析路径（提示/调试用） */
  via: 'cli' | 'server' | null
}

export function useMusicVideoBackground(
  songId: number | null,
  cliEnabled: boolean,
  /**
   * B站 本地插播曲目（哔哩哔哩页播放）：直接以其视频作为背景，
   * 优先级高于 songId 的本地绑定（bili 存在时忽略绑定查询）
   */
  biliBvid: string | null = null,
  biliCid = 0,
  /**
   * 视频背景分辨率（B站 qn，0=自动跟随账号默认档）。CLI DASH 与服务器
   * DASH 双轨均生效；MP4 直链路径忽略（固定 720P）。
   */
  qn = 0,
  /**
   * 服务器解析 DASH 模式：true 走服务器 DASH 双轨解析（清晰度由 qn
   * 参数决定，0=账号默认档），false 保持 720P MP4 直链。CLI 开关启用时
   * 本参数被绕过（已连接走 CLI DASH，未连接回退服务器 MP4）。
   */
  serverDash = false
): MusicVideoBackgroundState {
  // 通过 useSyncExternalStore 订阅绑定变化
  const getBindingSnapshot = useCallback(
    () => (biliBvid != null || songId == null ? null : getMusicVideo(songId)),
    [songId, biliBvid]
  )
  const storedBinding = useSyncExternalStore(
    subscribeMusicVideo,
    getBindingSnapshot
  )
  // B站 插播优先；useMemo 保持引用稳定以免 effect 重跑
  const binding: MusicVideoBinding | null = useMemo(
    () => (biliBvid != null ? { bvid: biliBvid, cid: biliCid } : storedBinding),
    [biliBvid, biliCid, storedBinding]
  )

  const [state, setState] = useState<MusicVideoBackgroundState>({
    status: 'idle',
    source: null,
    binding: null,
    via: null,
  })

  useEffect(() => {
    let cancelled = false
    void (async () => {
      if (!binding) {
        setState({ status: 'idle', source: null, binding: null, via: null })
        return
      }
      setState((prev) => ({
        ...prev,
        status: 'loading',
        binding,
        via: null,
      }))
      try {
        const pageUrl = `https://www.bilibili.com/video/${binding.bvid}`
        // CLI 已连接走 DASH，否则走 720P 直链
        const proxyUrl = cliEnabled ? getActiveCliProxyUrl() : null
        const effectiveQn = qn > 0 ? qn : DEFAULT_QN
        // 与音频解析共用缓存，避免同一视频占两份额度
        const cacheKey = biliVideoSourceKey(
          binding.bvid,
          binding.cid ?? 0,
          effectiveQn
        )
        if (!proxyUrl) {
          // 只复用同形态结果：DASH 走 MSE、MP4 直连，串用播不出
          const wantDash = !cliEnabled && serverDash
          const cached = getCachedBiliVideoSource<MusicVideoSource>(cacheKey)
          const matches =
            cached?.url != null &&
            (wantDash ? cached.format === 'dash' : cached.format !== 'dash')
          if (matches) {
            if (cancelled) return
            setState({
              status: 'ready',
              source: cached,
              binding,
              via: 'server',
            })
            return
          }
        }
        let resolved: MusicVideoSource
        let via: 'cli' | 'server'
        if (proxyUrl) {
          const r = await resolveBilibiliViaCli(
            proxyUrl,
            binding.bvid,
            binding.cid,
            qn > 0 ? qn : undefined,
            false,
            true
          )
          resolved = {
            url: r.videoUrl,
            audioUrl: r.audioUrl,
            format: (r.format as MusicVideoSource['format']) ?? 'dash',
            videoCodec: r.videoCodec,
            audioCodec: r.audioCodec,
            // DASH 容器时长不可靠，显式传入以写 MPD duration
            duration: r.duration,
          }
          via = 'cli'
        } else {
          // CLI 未连接时回退服务器 MP4（不回退 DASH）；仅 CLI 关闭时按 serverDash 选择
          const useServerDash = !cliEnabled && serverDash
          if (cliEnabled) {
            console.warn(
              '[useMusicVideoBackground] CLI 未连接，回退服务器 MP4 解析'
            )
          }
          if (useServerDash) {
            // qn>0 请求指定档，超权限时 B站 自动降档；0 用账号默认档
            const r = await resolveBilibiliWithOptions(
              pageUrl,
              qn > 0 ? qn : undefined,
              undefined,
              { forceDash: true }
            )
            resolved = {
              url: r.videoUrl,
              audioUrl: r.audioUrl,
              format: (r.format as MusicVideoSource['format']) ?? 'dash',
              videoCodec: r.videoCodec,
              audioCodec: r.audioCodec,
              duration: r.duration,
            }
          } else {
            const r = await resolveBilibiliWithOptions(
              pageUrl,
              DEFAULT_QN,
              undefined,
              { preferMp4: true }
            )
            resolved = {
              url: r.videoUrl,
              audioUrl: r.audioUrl,
              format: (r.format as MusicVideoSource['format']) ?? 'mp4',
              videoCodec: r.videoCodec,
              audioCodec: r.audioCodec,
              duration: r.duration,
            }
          }
          via = 'server'
        }
        if (cancelled) return
        if (!resolved.url) {
          setState({ status: 'error', source: null, binding, via })
          return
        }
        // 服务器结果入共享缓存；CLI 结果为本地代理地址，不混用
        if (!proxyUrl) {
          setCachedBiliVideoSource(cacheKey, {
            ...resolved,
          } as Record<string, unknown>)
        }
        setState({ status: 'ready', source: resolved, binding, via })
      } catch (err) {
        console.warn('[useMusicVideoBackground] 视频背景解析失败:', err)
        if (cancelled) return
        setState({ status: 'error', source: null, binding, via: null })
      }
    })()

    return () => {
      cancelled = true
    }
  }, [songId, binding, cliEnabled, qn, serverDash])

  return state
}
