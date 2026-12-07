import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { apiFetch } from '@/lib/api'
import {
  detectFormat,
  parseSubtitle,
  getSubtitleLabel,
  type SubtitleFormat,
  type ParsedCue,
} from '@/lib/subtitleParser'
import { buildServerFileProxyUrl } from '@/modules/server-files/serverFilesApi'
import {
  probeMkvSubtitleTracks,
  streamMkvSubtitleTrack,
} from '@/modules/subtitles/mkv-embedded'
import { matchEmbyTrackToMkvTrack } from '@/modules/subtitles/emby-mkv-match'
import {
  SUBTITLE_FONT_SCALE_DEFAULT,
  clampFontScale,
} from '@/modules/subtitles/render-metrics'
import { appendAuthToken } from '@/modules/player/services/url-proxy'
import {
  buildSettingsPayload,
  createProgressBroadcaster,
  createSettingsDebouncer,
  type SubtitleSettingsPayload,
} from '@/modules/subtitles/sync-payload'
import { t as translate } from '@/i18n'

export interface SubtitleTrack {
  /** 解析后的条目，兼容层与旧客户端使用 */
  cues: ParsedCue[]
  label: string
  lang?: string
  /**
   * 原始字幕脚本，目前只对 ASS/SSA 保留
   * libass 需要整份脚本，从 cues 反推会丢失样式与特效
   */
  source?: { text: string; format: 'ass' }
  /**
   * source.text 是否已定型：流式提取期间为 false，结束后为 true
   * 未定型时先用兼容层显示，定型后切 libass
   */
  sourceComplete?: boolean
  /** PGS 位图轨，libass 不处理位图，只能走兼容层 */
  bitmap?: boolean
}

/** 内嵌字幕轨道 */
export interface EmbeddedTrackInfo {
  index: number
  codecName: string
  language: string | null
  title: string | null
  label: string
  /** MKV TrackNumber，前端 demux 提取的轨道才有 */
  trackNumber?: number
  /** 前端 MKV demux 提取的轨道为 true */
  frontend?: boolean
  isExternal?: boolean
  embeddedOrdinal?: number
  fileSize?: number
}

/**
 * 内嵌字幕提取的源
 * server-files 走后端本地路径；webdav、openlist、emby、jellyfin 前端 MKV demux
 * 是唯一提取路径，directLink 下失败不回退；url 提供时优先走前端提取
 */
export type EmbeddedSource =
  | { kind: 'server-files'; path: string; url?: string }
  | { kind: 'webdav'; movieId: number; url?: string; directLink?: boolean }
  | { kind: 'openlist'; movieId: number; url?: string; directLink?: boolean }
  | {
      kind: 'emby'
      movieId: number
      url?: string
      mediaSourceId?: string
      directLink?: boolean
    }
  | {
      kind: 'jellyfin'
      movieId: number
      url?: string
      mediaSourceId?: string
      directLink?: boolean
    }

/** Emby/Jellyfin 字幕接口返回的格式 → subtitleParser 的 SubtitleFormat（'webvtt' → 'vtt'）。 */
function mapOutputFormat(format: string): SubtitleFormat {
  switch (format) {
    case 'ass':
      return 'ass'
    case 'webvtt':
      return 'vtt'
    case 'smi':
      return 'smi'
    case 'sub':
      return 'sub'
    default:
      return 'srt'
  }
}

/** 生成内封字幕轨道的展示标签。 */
function embeddedTrackLabel(track: {
  title?: string | null
  language?: string | null
  index: number
}): string {
  return (
    track.title ||
    track.language ||
    translate('轨道 {{index}}', { index: track.index })
  )
}

export interface SubtitleState {
  subtitleEnabled: boolean
  subtitleTracks: SubtitleTrack[]
  activeTrackIndex: number
  /** 字幕字号：占画面高度的百分比（2~12），渲染时按各端实际高度换算 px */
  subtitleFontScale: number
  /** 字幕时间偏移（秒），正值延迟显示，负值提前显示 */
  subtitleOffset: number
  /** 字幕水平位移（百分比，-50~50），正值右移 */
  subtitleShiftX: number
  /** 字幕垂直位移（百分比，-50~50），正值下移 */
  subtitleShiftY: number
  /** 字幕描边宽度（px，0~4），0 表示无描边 */
  subtitleStrokeWidth: number
  /** 字幕阴影模糊半径（px，0~12），0 表示无阴影 */
  subtitleShadowBlur: number
  /** 字幕字体族（CSS font-family），空串表示默认 */
  subtitleFontFamily: string
}

/**
 * 字幕同步载荷，拆成两包：subtitle-settings 只带标量（约几百字节，随滑杆高频发送），
 * subtitle-tracks 只带轨道内容（约 200KB，仅加删轨与提取完成时发送）
 * 字段全部可选，接收端缺哪个键就沿用本地值
 */
interface SubtitleBroadcastPayload {
  enabled?: boolean
  tracks?: SubtitleTrack[]
  activeIndex?: number
  /** 字号百分比（画面高度占比）；旧客户端发的是 px 的 fontSize，读不到时保持默认值 */
  fontScale?: number
  offset?: number
  shiftX?: number
  shiftY?: number
  strokeWidth?: number
  shadowBlur?: number
  fontFamily?: string
}

export interface UseSubtitlesOptions {
  roomId: string
  isHost: boolean
}

const DEFAULT_SUBTITLE_STATE: SubtitleState = {
  subtitleEnabled: false,
  subtitleTracks: [],
  activeTrackIndex: -1,
  subtitleFontScale: SUBTITLE_FONT_SCALE_DEFAULT,
  subtitleOffset: 0,
  subtitleShiftX: 0,
  subtitleShiftY: 0,
  subtitleStrokeWidth: 0,
  subtitleShadowBlur: 4,
  subtitleFontFamily: '',
}

/**
 * 只挑需要同步的标量，不要展开整份 state，
 * 否则 200KB 的 cues 与源文本会被塞回小包
 */
function toSettingsPayload(state: SubtitleState): SubtitleSettingsPayload {
  return {
    enabled: state.subtitleEnabled,
    activeIndex: state.activeTrackIndex,
    fontScale: state.subtitleFontScale,
    offset: state.subtitleOffset,
    shiftX: state.subtitleShiftX,
    shiftY: state.subtitleShiftY,
    strokeWidth: state.subtitleStrokeWidth,
    shadowBlur: state.subtitleShadowBlur,
    fontFamily: state.subtitleFontFamily,
  }
}

/**
 * 字幕状态管理 + socket 同步
 *
 * 房主变更状态后广播：标量走 subtitle-settings（小包 + 180ms 防抖），
 * 轨道内容走 subtitle-tracks（大包，仅轨道变化时发）
 * 观众监听这两个事件并应用，另兼容旧版整份的 subtitle-update
 *
 * 所有格式统一解析为 ParsedCue[]，纯数据可 JSON 序列化同步
 */
export function useSubtitles({ roomId, isHost }: UseSubtitlesOptions) {
  const { socket } = useSocket()
  const [state, setState] = useState<SubtitleState>(DEFAULT_SUBTITLE_STATE)

  // 观众自行改过设置后，房主广播只更新轨道数据，不覆盖本地选择
  const viewerPrefTouchedRef = useRef(false)
  /** 最新字幕状态镜像：延迟任务/回调读取，避免闭包陈旧 */
  const stateRef = useRef(state)
  useEffect(() => {
    stateRef.current = state
  }, [state])
  /**
   * 内嵌字幕提取的世代与取消：切影片或清空轨道时使进行中的提取失效
   * （abort 拉流 + epoch 丢弃 in-flight chunk），旧流不会污染新影片的轨道
   */
  const embeddedEpochRef = useRef(0)
  const extractedTracksRef = useRef(new Map<string, number>())
  const pendingTracksRef = useRef(new Set<string>())
  const embeddedAbortRef = useRef<AbortController | null>(null)
  /**
   * 内嵌字幕自动加载防重入：StrictMode 双执行与异步初始化会重跑加载 effect，
   * 相同 URL 的 loading/done 直接跳过，否则会重复建轨
   * clearTracks 只重置 done，loading 的流无法取消，保留标记防并行
   */
  const embeddedAutoLoadRef = useRef<{
    url: string
    status: 'loading' | 'done'
  } | null>(null)

  /**
   * 发送设置包（小）
   *
   * 依赖 socket/roomId 而不用 ref：重连时防抖器跟着重建，
   * 宁可丢掉 180ms 内的一包（重连后本就会全量补发），也不往断开的 socket 发
   */
  const sendSettings = useCallback(
    (payload: SubtitleSettingsPayload) => {
      if (!socket) return
      socket.emit('subtitle-settings', { roomId, ...payload })
    },
    [socket, roomId]
  )
  /** 防抖器只建一次；用 useMemo 而非 ref，render 期间不碰 ref */
  const settingsDebouncer = useMemo(
    () => createSettingsDebouncer<SubtitleSettingsPayload>(sendSettings),
    [sendSettings]
  )
  // 卸载时丢掉待发的设置包，避免 180ms 后往已离开的房间发
  useEffect(
    () => () => {
      settingsDebouncer.cancel()
    },
    [settingsDebouncer]
  )

  /**
   * 轨道内容包（大）：只在轨道变化时发送，且立即发，对观众是看得见的变化
   * 同时补发一份设置包，否则观众会看到新轨道但轨道号还是旧的
   */
  const broadcastTracks = useCallback(
    (next: SubtitleState) => {
      if (!socket || !isHost) return
      settingsDebouncer.cancel()
      sendSettings(buildSettingsPayload(toSettingsPayload(next)))
      socket.emit('subtitle-tracks', { roomId, tracks: next.subtitleTracks })
    },
    [socket, roomId, isHost, settingsDebouncer, sendSettings]
  )

  /**
   * 标量设置包（小）：180ms 防抖，只发滑杆拖动后的最后一档
   */
  const broadcastSettings = useCallback(
    (next: SubtitleState) => {
      if (!socket || !isHost) return
      settingsDebouncer.push(buildSettingsPayload(toSettingsPayload(next)))
    },
    [socket, isHost, settingsDebouncer]
  )

  const setEnabled = useCallback(
    (enabled: boolean) => {
      // 观众本地切换开关，标记偏好
      if (!isHost) viewerPrefTouchedRef.current = true
      setState((prev) => {
        const next: SubtitleState = {
          ...prev,
          subtitleEnabled: enabled,
          activeTrackIndex:
            enabled &&
            prev.activeTrackIndex < 0 &&
            prev.subtitleTracks.length > 0
              ? 0
              : prev.activeTrackIndex,
        }
        // 只改了开关这一个标量，走设置小包
        broadcastSettings(next)
        return next
      })
    },
    [broadcastSettings, isHost]
  )

  const setActiveTrack = useCallback(
    (index: number) => {
      // 观众本地切换轨道同样标记偏好
      if (!isHost) viewerPrefTouchedRef.current = true
      setState((prev) => {
        const next: SubtitleState = { ...prev, activeTrackIndex: index }
        broadcastSettings(next)
        return next
      })
    },
    [broadcastSettings, isHost]
  )

  /**
   * 解析字幕内容并添加为轨道
   */
  const addParsedTrack = useCallback(
    (
      content: string,
      filename: string,
      format: SubtitleFormat,
      customLabel?: string,
      lang?: string
    ) => {
      const cues = parseSubtitle(content, format)
      const label = customLabel?.trim() || getSubtitleLabel(filename)

      setState((prev) => {
        const track: SubtitleTrack = {
          cues,
          label:
            label ||
            translate('字幕 {{index}}', {
              index: prev.subtitleTracks.length + 1,
            }),
          lang: lang?.trim() || undefined,
          // ASS/SSA 留原始脚本给 libass；其它格式没有可复用的样式信息
          ...(format === 'ass'
            ? { source: { text: content, format: 'ass' as const } }
            : {}),
          sourceComplete: true,
        }
        const next: SubtitleState = {
          ...prev,
          subtitleTracks: [...prev.subtitleTracks, track],
          subtitleEnabled: true,
          activeTrackIndex: prev.subtitleTracks.length,
        }
        broadcastTracks(next)
        return next
      })
    },
    [broadcastTracks]
  )

  const addTrackFromUrl = useCallback(
    async (url: string, label?: string, lang?: string) => {
      const trimmedUrl = url.trim()
      if (!trimmedUrl) return

      // fetch 内容后综合文件名+内容检测格式
      try {
        const res = await fetch(trimmedUrl)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const content = await res.text()
        const detected = detectFormat(trimmedUrl, content)
        const filename =
          trimmedUrl.split('/').pop()?.split('?')[0] || 'subtitle'
        addParsedTrack(content, filename, detected, label, lang)
      } catch (err) {
        console.error('[useSubtitles] fetch subtitle URL failed:', err)
        // fetch 失败时添加空轨道
        setState((prev) => {
          const track: SubtitleTrack = {
            cues: [],
            label:
              label?.trim() ||
              translate('字幕 {{index}}', {
                index: prev.subtitleTracks.length + 1,
              }),
            lang: lang?.trim() || undefined,
          }
          const next: SubtitleState = {
            ...prev,
            subtitleTracks: [...prev.subtitleTracks, track],
            subtitleEnabled: true,
            activeTrackIndex: prev.subtitleTracks.length,
          }
          broadcastTracks(next)
          return next
        })
      }
    },
    [broadcastTracks, addParsedTrack]
  )

  const addTrackFromFile = useCallback(
    (file: File) => {
      const reader = new FileReader()
      reader.onload = () => {
        const content = reader.result
        if (typeof content !== 'string') return
        const format = detectFormat(file.name, content)
        addParsedTrack(content, file.name, format)
      }
      reader.onerror = () => {
        console.error('[useSubtitles] read file error:', reader.error)
      }
      reader.readAsText(file)
    },
    [addParsedTrack]
  )

  /** 从字幕内容直接添加轨道（供目录浏览器使用） */
  const addTrackFromContent = useCallback(
    (content: string, filename: string, format: string) => {
      const fmt = format.toLowerCase() as SubtitleFormat
      addParsedTrack(content, filename, fmt)
    },
    [addParsedTrack]
  )

  const clearTracks = useCallback(() => {
    // 使进行中的提取失效：abort 拉流并递增世代丢弃 in-flight chunk
    embeddedEpochRef.current++
    extractedTracksRef.current.clear()
    pendingTracksRef.current = new Set()
    embeddedAbortRef.current?.abort()
    embeddedAbortRef.current = null
    // done 允许下次重新加载；loading 的流已被 abort，标记留作防并行
    if (embeddedAutoLoadRef.current?.status === 'done') {
      embeddedAutoLoadRef.current = null
    }
    setState((prev) => {
      const next: SubtitleState = {
        ...prev,
        subtitleTracks: [],
        subtitleEnabled: false,
        activeTrackIndex: -1,
        subtitleOffset: 0,
      }
      broadcastTracks(next)
      return next
    })
  }, [broadcastTracks])

  /**
   * 仅取消进行中的提取流，不动轨道数据、不广播
   * 中转源的探测与补齐是持续数分钟的 Range 拉流，切影片或卸载时必须显式取消，
   * 否则服务器中转流量会一直跑到自然结束
   */
  const cancelEmbeddedExtraction = useCallback(() => {
    embeddedEpochRef.current++
    extractedTracksRef.current.clear()
    pendingTracksRef.current = new Set()
    embeddedAbortRef.current?.abort()
    embeddedAbortRef.current = null
    // 被取消的流不会走到 finish()，残留 loading 会让下次同 URL 被误跳过
    if (embeddedAutoLoadRef.current?.status === 'loading') {
      embeddedAutoLoadRef.current = null
    }
  }, [])

  /** 自动搜索影片同目录下的字幕文件并加载 */
  const searchAutoSubtitles = useCallback(
    async (movieId: number): Promise<number> => {
      if (!isHost) return 0
      try {
        const res = await apiFetch(`/api/subtitles/search?movieId=${movieId}`)
        const data = (await res.json()) as {
          success: boolean
          subtitles?: { filename: string; format: string; content: string }[]
          message?: string
        }
        if (!res.ok || !data.success || !data.subtitles) {
          return 0
        }

        const found = data.subtitles
        if (found.length === 0) return 0

        const newTracks: SubtitleTrack[] = found.map((sub) => {
          const format = sub.format as SubtitleFormat
          const cues = parseSubtitle(sub.content, format)
          const label = getSubtitleLabel(sub.filename) || sub.filename
          return {
            cues,
            label,
            lang: undefined,
            ...(format === 'ass'
              ? { source: { text: sub.content, format: 'ass' as const } }
              : {}),
            sourceComplete: true,
          }
        })

        // 清空旧轨道并加载新轨道
        setState((prev) => {
          const next: SubtitleState = {
            ...prev,
            subtitleTracks: newTracks,
            subtitleEnabled: true,
            activeTrackIndex: 0,
          }
          broadcastTracks(next)
          return next
        })
        return found.length
      } catch (err) {
        console.error('[useSubtitles] auto search failed:', err)
        return 0
      }
    },
    [isHost, broadcastTracks]
  )

  /**
   * 前端流式提取 MKV 字幕轨：首段到达即建轨生效，后台逐批补齐 cues
   *
   * 首段到达 resolve；首段前失败或轨为空 reject（调用方走回退）；
   * 首段后中断保留已提取部分。提取期间按节流间隔广播进度快照（不带未定型的
   * 源文本），完成后再广播一次全量；GB 级片源经网盘跳转完整提取可能要 1~2 小时，
   * 只在结束时广播会让观众长时间没有字幕
   *
   * @param activate 建轨时是否激活为当前字幕轨
   */
  const streamEmbeddedTrack = useCallback(
    (
      url: string,
      track: { trackNumber: number; label: string; language: string | null },
      activate: boolean,
      getPriorityTime?: () => number | null,
      signal?: AbortSignal,
      knownSize?: number,
      key?: string
    ): Promise<void> => {
      // 捕获提取世代：clearTracks/切影片递增后，本流的所有 chunk 丢弃
      const epoch = embeddedEpochRef.current
      const trackKey = key ?? JSON.stringify(['mkv', url, track.trackNumber])
      return new Promise<void>((resolve, reject) => {
        let settled = false
        let broadcastDone = false
        /**
         * 已累积的 ASS 源文本：流式接口首块带头部、后续只有 Dialogue 行，
         * 顺序拼接即得完整脚本
         */
        let sourceText = ''
        let receivedCues = 0
        /**
         * 提取中的进度快照：取最新状态里的本轨，去掉未定型的源文本
         * （sourceComplete 为 false 时观众只走兼容层渲染，用不到它，包体减半）
         */
        const progress = createProgressBroadcaster(() => {
          if (broadcastDone) return
          if (embeddedEpochRef.current !== epoch || signal?.aborted) return
          const snapshot = stateRef.current
          const index = extractedTracksRef.current.get(trackKey)
          if (index == null) return
          const target = snapshot.subtitleTracks[index]
          if (!target || target.sourceComplete) return
          const withoutSource: SubtitleTrack = { ...target }
          delete withoutSource.source
          const subtitleTracks = [...snapshot.subtitleTracks]
          subtitleTracks[index] = withoutSource
          broadcastTracks({ ...snapshot, subtitleTracks })
        })
        /** 提取结束（成功或中断）：把 source 标记为定型后全量广播一次 */
        const finishSource = () => {
          progress.cancel()
          if (broadcastDone) return
          if (embeddedEpochRef.current !== epoch || signal?.aborted) return
          broadcastDone = true
          setState((prev) => {
            if (embeddedEpochRef.current !== epoch || signal?.aborted)
              return prev
            const index = extractedTracksRef.current.get(trackKey)
            const target =
              index == null ? undefined : prev.subtitleTracks[index]
            if (!target || target.sourceComplete) {
              broadcastTracks(prev)
              return prev
            }
            const subtitleTracks = [...prev.subtitleTracks]
            subtitleTracks[index!] = {
              ...target,
              source:
                target.source ??
                (sourceText
                  ? { text: sourceText, format: 'ass' as const }
                  : undefined),
              sourceComplete: true,
            }
            const next: SubtitleState = { ...prev, subtitleTracks }
            broadcastTracks(next)
            return next
          })
        }
        streamMkvSubtitleTrack(url, track.trackNumber, {
          getPriorityTime,
          signal,
          knownSize,
          onSource: (delta) => {
            if (embeddedEpochRef.current !== epoch || signal?.aborted) return
            sourceText = delta.first ? delta.text : sourceText + delta.text
          },
          onChunk: (chunk) => {
            if (embeddedEpochRef.current !== epoch || signal?.aborted) return
            const cues = chunk.cues ?? parseSubtitle(chunk.text, chunk.format)
            if (cues.length === 0) return
            setState((prev) => {
              if (embeddedEpochRef.current !== epoch || signal?.aborted)
                return prev
              const index =
                extractedTracksRef.current.get(trackKey) ??
                prev.subtitleTracks.length
              const existing = prev.subtitleTracks[index]
              const cueKey = (c: ParsedCue) =>
                `${c.start}:${c.text}:${c.bitmap?.x ?? ''}:${c.bitmap?.y ?? ''}`
              const seen = new Set(existing?.cues.map(cueKey))
              const unique = cues.filter((cue) => {
                const id = cueKey(cue)
                if (seen.has(id)) return false
                seen.add(id)
                return true
              })
              // 源文本可能比 cues 涨得更快（批内全是重复 cue 时也要更新）
              const hasSourceUpdate =
                sourceText.length > 0 && sourceText !== existing?.source?.text
              const sourcePatch = hasSourceUpdate
                ? {
                    source: { text: sourceText, format: 'ass' as const },
                    sourceComplete: false,
                  }
                : {}
              const bitmapPatch = chunk.bitmap ? { bitmap: true } : {}
              if (existing) {
                if (unique.length === 0 && !hasSourceUpdate) return prev
                const subtitleTracks = [...prev.subtitleTracks]
                subtitleTracks[index] = {
                  ...existing,
                  cues:
                    unique.length > 0
                      ? [...existing.cues, ...unique]
                      : existing.cues,
                  ...sourcePatch,
                  ...bitmapPatch,
                }
                return { ...prev, subtitleTracks }
              }
              extractedTracksRef.current.set(trackKey, index)
              return {
                ...prev,
                subtitleTracks: [
                  ...prev.subtitleTracks,
                  {
                    cues: unique,
                    label: track.label,
                    lang: track.language || undefined,
                    ...sourcePatch,
                    ...bitmapPatch,
                  },
                ],
                subtitleEnabled: true,
                activeTrackIndex: activate ? index : prev.activeTrackIndex,
              }
            })
            receivedCues += cues.length
            progress.notify(receivedCues)
            if (!settled) {
              settled = true
              resolve()
            }
          },
        }).then(
          () => {
            progress.cancel()
            if (embeddedEpochRef.current !== epoch) {
              if (!settled) reject(new Error(translate('字幕提取已取消')))
              return
            }
            if (!settled) {
              settled = true
              reject(new Error(translate('字幕轨为空')))
              return
            }
            // 提取完成：source 定型 + 广播全量同步观众
            finishSource()
          },
          (err) => {
            progress.cancel()
            if (embeddedEpochRef.current !== epoch) {
              if (!settled) reject(err)
              return
            }
            if (!settled) {
              settled = true
              reject(err)
            } else {
              console.error(
                '[useSubtitles] 流式提取中断（保留已提取部分）：',
                err instanceof Error ? err.message : err
              )
              // 已提取的部分仍可用：同样标记定型，避免 libass 一直等不到完整脚本
              finishSource()
            }
          }
        )
      })
    },
    [broadcastTracks]
  )

  /**
   * 加载视频文件中的内嵌字幕轨道，全部走前端 MKV demux 提取，无回退
   * @param filePath server-files 路径
   * @param sourceUrl 挂载源（webdav/openlist）播放 URL
   */
  const loadEmbeddedSubtitles = useCallback(
    async (
      filePath: string,
      sourceUrl?: string,
      getPriorityTime?: () => number | null
    ): Promise<number> => {
      // 观众已从广播拿到轨道时无需本地提取；房主提取中或广播缺失时才本地提取
      if (!isHost && stateRef.current.subtitleTracks.length > 0) return 0

      // mkv-embedded 的 fetch 带不了 Authorization 头，本站 /api/ URL 必须附加
      // token query，否则 401 会被当成未检测到字幕。直链原样返回
      const rawUrl = sourceUrl ?? buildServerFileProxyUrl(filePath)
      const url = appendAuthToken(rawUrl)

      // 同一 URL 加载中或已完成时直接跳过，避免 StrictMode 与 effect 重跑重复建轨
      if (embeddedAutoLoadRef.current?.url === url) return 0
      embeddedAutoLoadRef.current = { url, status: 'loading' }

      // 上一个提取流还在跑则先取消
      embeddedAbortRef.current?.abort()
      const controller = new AbortController()
      embeddedAbortRef.current = controller

      const finish = (started: number): number => {
        embeddedAutoLoadRef.current = { url, status: 'done' }
        return started
      }

      try {
        const probed = await probeMkvSubtitleTracks(
          url,
          undefined,
          controller.signal
        )
        const extractable = probed.filter((t) => t.supported)
        let started = 0
        for (const track of extractable) {
          try {
            // 逐轨 await 首段（秒级），后台继续补齐后续 cues
            await streamEmbeddedTrack(
              url,
              {
                trackNumber: track.trackNumber,
                label: track.label,
                language: track.language,
              },
              started === 0, // 首条成功轨激活；后续轨保持当前激活不变
              getPriorityTime,
              controller.signal,
              undefined,
              JSON.stringify(['mkv', rawUrl, track.trackNumber])
            )
            started++
          } catch (err) {
            if (controller.signal.aborted) return 0
            console.error(
              '[useSubtitles] frontend stream embedded subtitle failed:',
              track.trackNumber,
              err
            )
          }
        }
        if (started > 0) {
          // 首段已到达，后台继续补齐
          return finish(started)
        }
        // 一条都没提出来（非 MKV 容器 / 不支持的编码）
        console.info(
          '[useSubtitles] 前端提取内嵌字幕不可用（非 MKV / 不支持的编码 / CORS 拒绝），跳过自动加载'
        )
        return finish(0)
      } catch (err) {
        if (controller.signal.aborted) return 0
        console.info(
          '[useSubtitles] 前端探测内嵌字幕失败，跳过（无后端回退）：',
          err instanceof Error ? err.message : err
        )
        embeddedAutoLoadRef.current = null
        return 0
      }
    },
    [isHost, streamEmbeddedTrack]
  )

  /**
   * 列出视频文件内的内嵌字幕轨道，仅探测不提取
   * server-files、webdav、openlist 走前端 MKV demux；emby、jellyfin 走其后端 PlaybackInfo
   */
  const listEmbeddedTracks = useCallback(
    async (source: EmbeddedSource): Promise<EmbeddedTrackInfo[]> => {
      if (!isHost) return []
      // server-files 恒有代理 URL，挂载源带 URL 时同样可探测
      // /api/ URL 需附加 token query，否则 401
      if (source.kind !== 'emby' && source.kind !== 'jellyfin') {
        const url = appendAuthToken(
          source.kind === 'server-files'
            ? source.url || buildServerFileProxyUrl(source.path)
            : source.url
        )
        if (url) {
          try {
            const probed = await probeMkvSubtitleTracks(url)
            return probed.map((t, i) => ({
              index: i,
              codecName: t.codecId,
              language: t.language,
              title: t.title,
              label: t.label,
              trackNumber: t.trackNumber,
              frontend: true,
            }))
          } catch (err) {
            // 直链服务器未开 CORS 或非 MKV 容器时只能失败，无回退
            console.info(
              '[useSubtitles] 前端探测字幕轨失败（无后端回退）：',
              err instanceof Error ? err.message : err
            )
          }
        }
        return []
      }
      try {
        const query = new URLSearchParams({ movieId: String(source.movieId) })
        if (source.mediaSourceId) query.set('ms', source.mediaSourceId)
        const res = await apiFetch(`/api/subtitles/embedded-tracks?${query}`)
        const data = (await res.json()) as {
          success: boolean
          tracks?: EmbeddedTrackInfo[]
          fileSize?: number
          message?: string
        }
        if (!res.ok || !data.success || !data.tracks) {
          throw new Error(data.message || translate('获取内嵌字幕轨道失败'))
        }
        if (data.tracks.length > 0) {
          let ordinal = 0
          return data.tracks.map((track) => {
            const isExternal = track.isExternal === true
            const next = {
              ...track,
              fileSize: data.fileSize,
              ...(track.embeddedOrdinal == null && !isExternal
                ? { embeddedOrdinal: ordinal }
                : {}),
            }
            if (!isExternal) ordinal++
            return next
          })
        }
        console.info(
          '[useSubtitles] Emby returned no tracks; probing playback URL'
        )
      } catch (err) {
        console.info(
          '[useSubtitles] Emby track listing failed; probing playback URL:',
          err
        )
      }
      if (source.url) {
        try {
          return (
            await probeMkvSubtitleTracks(appendAuthToken(source.url))
          ).map((track, i) => ({
            index: i,
            codecName: track.codecId,
            language: track.language,
            title: track.title,
            label: track.label,
            trackNumber: track.trackNumber,
            frontend: true,
          }))
        } catch (probeErr) {
          console.info(
            '[useSubtitles] Emby MKV subtitle probe failed:',
            probeErr
          )
        }
      }
      return []
    },
    [isHost]
  )

  /**
   * 提取指定一条内嵌字幕轨道并添加为可播放轨道
   * 前端标记的轨道走 MKV demux 流式提取，emby、jellyfin 走其 Subtitles Stream 端点
   */
  const extractEmbeddedTrack = useCallback(
    async (
      source: EmbeddedSource,
      track: EmbeddedTrackInfo,
      getPriorityTime?: () => number | null
    ): Promise<number> => {
      if (!isHost) return 0
      const epoch = embeddedEpochRef.current
      const controller = embeddedAbortRef.current ?? new AbortController()
      embeddedAbortRef.current = controller
      const { signal } = controller
      const isCurrent = () =>
        embeddedEpochRef.current === epoch && !signal.aborted
      const rawUrl =
        source.kind === 'server-files'
          ? source.url || buildServerFileProxyUrl(source.path)
          : source.url
      let key: string
      if (track.frontend) {
        if (!rawUrl || track.trackNumber == null) return 0
        key = JSON.stringify(['mkv', rawUrl, track.trackNumber])
      } else {
        if (source.kind !== 'emby' && source.kind !== 'jellyfin') return 0
        key = JSON.stringify([
          source.kind,
          source.movieId,
          source.mediaSourceId ?? '',
          track.index,
        ])
      }

      const activateExisting = () => {
        const index = extractedTracksRef.current.get(key)
        if (index == null) return false
        if (!stateRef.current.subtitleTracks[index]) {
          extractedTracksRef.current.delete(key)
          return false
        }
        setState((prev) => {
          if (!isCurrent() || !prev.subtitleTracks[index]) return prev
          const next = {
            ...prev,
            activeTrackIndex: index,
            subtitleEnabled: true,
          }
          broadcastSettings(next)
          return next
        })
        return true
      }
      if (activateExisting()) return 1
      const pending = pendingTracksRef.current
      if (pending.has(key)) return 0
      pending.add(key)

      const streamTrack = async (
        trackNumber: number,
        label: string,
        language: string | null
      ) => {
        if (!isCurrent() || !rawUrl) return 0
        await streamEmbeddedTrack(
          appendAuthToken(rawUrl),
          { trackNumber, label, language },
          true,
          getPriorityTime,
          signal,
          track.fileSize,
          key
        )
        return isCurrent() ? 1 : 0
      }
      try {
        // 合成的 MKV 轨道索引不能用于服务端取轨
        if (track.frontend)
          return await streamTrack(
            track.trackNumber!,
            track.label,
            track.language
          )
        if (source.kind !== 'emby' && source.kind !== 'jellyfin') return 0
        try {
          const query = new URLSearchParams({
            movieId: String(source.movieId),
            index: String(track.index),
          })
          if (source.mediaSourceId) query.set('ms', source.mediaSourceId)
          const res = await apiFetch(
            `/api/subtitles/embedded-extract?${query}`,
            { signal }
          )
          if (!isCurrent()) return 0
          const data = (await res.json()) as {
            success: boolean
            content?: string
            format?: string
            label?: string
            language?: string | null
            message?: string
          }
          if (!isCurrent()) return 0
          if (!res.ok || !data.success || !data.content) {
            throw new Error(data.message || translate('提取内嵌字幕失败'))
          }
          const subFormat = mapOutputFormat(data.format || 'srt')
          const cues = parseSubtitle(data.content, subFormat)
          if (cues.length === 0)
            throw new Error('Subtitle response contains no cues')
          const newTrack: SubtitleTrack = {
            cues,
            label: track.label || data.label || embeddedTrackLabel(track),
            lang: data.language ?? track.language ?? undefined,
            ...(subFormat === 'ass'
              ? { source: { text: data.content, format: 'ass' as const } }
              : {}),
            sourceComplete: true,
          }
          setState((prev) => {
            if (!isCurrent()) return prev
            const index =
              extractedTracksRef.current.get(key) ?? prev.subtitleTracks.length
            extractedTracksRef.current.set(key, index)
            const next: SubtitleState = {
              ...prev,
              subtitleTracks: prev.subtitleTracks[index]
                ? prev.subtitleTracks
                : [...prev.subtitleTracks, newTrack],
              subtitleEnabled: true,
              activeTrackIndex: index,
            }
            broadcastTracks(next)
            return next
          })
          return 1
        } catch (err) {
          if (!isCurrent()) return 0
          if (track.isExternal || !rawUrl) throw err
          console.info(
            '[useSubtitles] Emby subtitle extraction failed; trying MKV:',
            err
          )
          const probed = await probeMkvSubtitleTracks(
            appendAuthToken(rawUrl),
            undefined,
            signal
          )
          if (!isCurrent()) return 0
          const matched = matchEmbyTrackToMkvTrack(track, probed)
          if (!matched?.supported) return 0
          return await streamTrack(
            matched.trackNumber,
            track.label || matched.label,
            track.language ?? matched.language
          )
        }
      } catch (err) {
        if (isCurrent())
          console.info(
            '[useSubtitles] extract embedded track failed:',
            track.index,
            err
          )
        return 0
      } finally {
        // React 可能还没提交首批数据的更新，等同一队列提交后再解除防重入
        setState((prev) => {
          pending.delete(key)
          return prev
        })
      }
    },
    [isHost, broadcastTracks, broadcastSettings, streamEmbeddedTrack]
  )

  /** 设置字号（画面高度百分比，自动夹到 2~12） */
  const setFontScale = useCallback(
    (scale: number) => {
      // 观众本地调字号，标记偏好
      if (!isHost) viewerPrefTouchedRef.current = true
      setState((prev) => {
        const next: SubtitleState = {
          ...prev,
          subtitleFontScale: clampFontScale(scale),
        }
        broadcastSettings(next)
        return next
      })
    },
    [broadcastSettings, isHost]
  )

  const setOffset = useCallback(
    (offset: number) => {
      // 观众本地调偏移，标记偏好
      if (!isHost) viewerPrefTouchedRef.current = true
      setState((prev) => {
        const next: SubtitleState = { ...prev, subtitleOffset: offset }
        broadcastSettings(next)
        return next
      })
    },
    [broadcastSettings, isHost]
  )

  const setShiftX = useCallback(
    (shiftX: number) => {
      // 观众本地调水平位移，标记偏好
      if (!isHost) viewerPrefTouchedRef.current = true
      setState((prev) => {
        const next: SubtitleState = { ...prev, subtitleShiftX: shiftX }
        broadcastSettings(next)
        return next
      })
    },
    [broadcastSettings, isHost]
  )

  const setShiftY = useCallback(
    (shiftY: number) => {
      // 观众本地调垂直位移，标记偏好
      if (!isHost) viewerPrefTouchedRef.current = true
      setState((prev) => {
        const next: SubtitleState = { ...prev, subtitleShiftY: shiftY }
        broadcastSettings(next)
        return next
      })
    },
    [broadcastSettings, isHost]
  )

  const setStrokeWidth = useCallback(
    (strokeWidth: number) => {
      // 观众本地调描边，标记偏好
      if (!isHost) viewerPrefTouchedRef.current = true
      setState((prev) => {
        const next: SubtitleState = {
          ...prev,
          subtitleStrokeWidth: strokeWidth,
        }
        broadcastSettings(next)
        return next
      })
    },
    [broadcastSettings, isHost]
  )

  const setShadowBlur = useCallback(
    (shadowBlur: number) => {
      // 观众本地调阴影，标记偏好
      if (!isHost) viewerPrefTouchedRef.current = true
      setState((prev) => {
        const next: SubtitleState = { ...prev, subtitleShadowBlur: shadowBlur }
        broadcastSettings(next)
        return next
      })
    },
    [broadcastSettings, isHost]
  )

  const setFontFamily = useCallback(
    (fontFamily: string) => {
      // 观众本地换字体，标记偏好
      if (!isHost) viewerPrefTouchedRef.current = true
      setState((prev) => {
        const next: SubtitleState = { ...prev, subtitleFontFamily: fontFamily }
        broadcastSettings(next)
        return next
      })
    },
    [broadcastSettings, isHost]
  )

  // 观众接收房主的字幕广播
  useEffect(() => {
    if (!socket || isHost) return
    const handler = (
      payload: Partial<SubtitleBroadcastPayload> | undefined
    ) => {
      if (!payload) return
      // 房主清空字幕（切影片）时，观众本地进行中的提取流一并失效
      if (Array.isArray(payload.tracks) && payload.tracks.length === 0) {
        embeddedEpochRef.current++
        extractedTracksRef.current.clear()
        pendingTracksRef.current = new Set()
        embeddedAbortRef.current?.abort()
        embeddedAbortRef.current = null
      }
      // 观众改过本地偏好后，广播只更新轨道数据，偏好字段保持本地值
      const touched = viewerPrefTouchedRef.current
      setState((prev) => ({
        subtitleEnabled: touched
          ? prev.subtitleEnabled
          : (payload.enabled ?? prev.subtitleEnabled),
        // 轨道数据以房主广播为基准；仅当本地同索引轨道 label 一致且 cues 更多时
        // 保留本地那条，本地流式提取进度可能领先房主快照，替换会打断进行中的流
        subtitleTracks: payload.tracks
          ? payload.tracks.map((t, i) => {
              const local = prev.subtitleTracks[i]
              return local &&
                local.label === t.label &&
                local.cues.length > t.cues.length
                ? local
                : t
            })
          : prev.subtitleTracks,
        activeTrackIndex: touched
          ? prev.activeTrackIndex
          : (payload.activeIndex ?? prev.activeTrackIndex),
        subtitleFontScale: touched
          ? prev.subtitleFontScale
          : (payload.fontScale ?? prev.subtitleFontScale),
        subtitleOffset: touched
          ? prev.subtitleOffset
          : (payload.offset ?? prev.subtitleOffset),
        subtitleShiftX: touched
          ? prev.subtitleShiftX
          : (payload.shiftX ?? prev.subtitleShiftX),
        subtitleShiftY: touched
          ? prev.subtitleShiftY
          : (payload.shiftY ?? prev.subtitleShiftY),
        subtitleStrokeWidth: touched
          ? prev.subtitleStrokeWidth
          : (payload.strokeWidth ?? prev.subtitleStrokeWidth),
        subtitleShadowBlur: touched
          ? prev.subtitleShadowBlur
          : (payload.shadowBlur ?? prev.subtitleShadowBlur),
        subtitleFontFamily: touched
          ? prev.subtitleFontFamily
          : (payload.fontFamily ?? prev.subtitleFontFamily),
      }))
    }
    // 两个分包与旧版整份的 subtitle-update 共用一套合并逻辑，缺的键沿用本地
    const events = [
      'subtitle-settings',
      'subtitle-tracks',
      'subtitle-update',
    ] as const
    for (const event of events) socket.on(event, handler)
    // 加入时后端回发的字幕状态早于本监听器挂载，会丢，挂载后主动补拉一次
    socket.emit('subtitle-request', { roomId })
    return () => {
      for (const event of events) socket.off(event, handler)
    }
  }, [socket, isHost, roomId])

  // 卸载时中止进行中的提取流：它不随播放器 cleanup 终止，
  // 不 abort 会一直对中转 URL 拉流量
  useEffect(() => {
    return () => {
      embeddedAbortRef.current?.abort()
      embeddedAbortRef.current = null
    }
  }, [])

  return {
    ...state,
    setEnabled,
    setActiveTrack,
    addTrackFromUrl,
    addTrackFromFile,
    addTrackFromContent,
    clearTracks,
    cancelEmbeddedExtraction,
    searchAutoSubtitles,
    loadEmbeddedSubtitles,
    listEmbeddedTracks,
    extractEmbeddedTrack,
    setFontScale,
    setOffset,
    setShiftX,
    setShiftY,
    setStrokeWidth,
    setShadowBlur,
    setFontFamily,
  }
}
