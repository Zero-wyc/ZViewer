/**
 * B站 缓冲模式服务：协调 IndexedDB 缓存与 m4s 下载，房主端与观众端共用
 * 缓存键：房主端用 movie.url + cid + qn，观众端无 movie 时用空串 + cid + qn
 */
import type { WatchTogetherState } from '@/modules/sync-playback/types'
import {
  buildCacheKey,
  getCacheEntry,
  setCacheEntry,
  deleteCacheEntry,
  type BufferCacheEntry,
} from './buffer-cache'
import {
  downloadBilibiliDashStreams,
  DownloadError,
  UrlExpiredError,
  DownloadAbortedError,
} from './bilibili-downloader'
import { t } from '@/i18n'

export interface BufferProgress {
  /** 已下载字节数 */
  downloaded: number
  /** 总字节数（未知时等于 downloaded） */
  total: number
  /** 视频标题（用于 UI 显示） */
  title: string
}

export interface FetchBlobsOptions {
  /** 房主广播的播放状态（含 sourceUrl/audioUrl/cid/currentQn 等） */
  state: WatchTogetherState
  /** B站 BV 号或影片 URL（房主端可传，观众端可不传） */
  bvid?: string
  /** 视频标题（用于 UI 显示，未提供时使用 "当前视频"） */
  title?: string
  /** 下载进度回调 */
  onProgress?: (progress: BufferProgress) => void
  /** 取消信号 */
  signal?: AbortSignal
}

export interface FetchBlobsResult {
  videoBlob: Blob
  audioBlob: Blob
  /** 缓存键（用于后续清理或追踪） */
  cacheKey: string
  /** 是否命中缓存（true=直接复用，false=刚下载） */
  fromCache: boolean
}

/** 单视频视频+音频合计上限：整片驻留内存并写 IndexedDB，过大易 OOM */
const MAX_BUFFER_TOTAL_BYTES = 800 * 1024 * 1024 // 800MB

/**
 * 从 B站 CDN 下载完整 m4s 流到 IndexedDB，命中缓存时直接复用
 * 超出 MAX_BUFFER_TOTAL_BYTES 则中止；只在写入缓存失败时删除条目，避免误删并发任务写入的缓存
 * 错误由调用方捕获 DownloadError / UrlExpiredError / DownloadAbortedError
 */
export async function fetchBlobsForBufferMode(
  options: FetchBlobsOptions
): Promise<FetchBlobsResult> {
  const { state, bvid = '', title, onProgress, signal } = options

  if (!state.audioUrl || !state.cid) {
    throw new Error(t('缓冲模式需要 DASH 源的 audioUrl 和 cid'))
  }

  const cacheKey = buildCacheKey(bvid, state.cid, state.currentQn)
  const displayTitle = title || t('当前视频')

  const cached = await getCacheEntry(cacheKey)
  if (cached) {
    console.log(
      `[buffer-mode] 缓冲模式命中缓存: ${cacheKey}, ` +
        `video=${(cached.videoBlob.size / 1024 / 1024).toFixed(1)}MB, ` +
        `audio=${(cached.audioBlob.size / 1024 / 1024).toFixed(1)}MB`
    )
    return {
      videoBlob: cached.videoBlob,
      audioBlob: cached.audioBlob,
      cacheKey,
      fromCache: true,
    }
  }

  console.log(`[buffer-mode] 缓冲模式开始下载: ${cacheKey}`)

  // 合并外部取消（切源/卸载）与超上限主动中止
  const externalSignal = signal
  const internalController = new AbortController()
  const forwardAbort = () => internalController.abort()
  externalSignal?.addEventListener('abort', forwardAbort)
  let overLimit = false
  /** 是否已尝试写入缓存，用于失败时精确清理 */
  let writeAttempted = false

  try {
    onProgress?.({ downloaded: 0, total: 1, title: displayTitle })

    const { videoBlob, audioBlob, totalBytes } =
      await downloadBilibiliDashStreams(
        state.sourceUrl,
        state.audioUrl,
        (downloaded, total) => {
          // 首次得知总大小即检查上限，超限立即中止（不继续拉满带宽）
          if (total > MAX_BUFFER_TOTAL_BYTES && !overLimit) {
            overLimit = true
            internalController.abort()
            return
          }
          onProgress?.({
            downloaded,
            total: total || downloaded,
            title: displayTitle,
          })
        },
        internalController.signal
      )

    const entry: BufferCacheEntry = {
      key: cacheKey,
      bvid,
      cid: state.cid,
      qn: state.currentQn ?? 0,
      videoBlob,
      audioBlob,
      videoCodec: state.videoCodec,
      audioCodec: state.audioCodec,
      duration: state.duration,
      title,
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
    }
    writeAttempted = true
    await setCacheEntry(entry)

    console.log(
      `[buffer-mode] 缓冲模式下载完成: ${(totalBytes / 1024 / 1024).toFixed(1)}MB`
    )
    return { videoBlob, audioBlob, cacheKey, fromCache: false }
  } catch (err) {
    // 超上限被中止时转成 DownloadError 提示
    if (overLimit && err instanceof DownloadAbortedError) {
      throw new DownloadError(
        t(
          '视频过大（超过 {{value}}MB），已取消缓冲下载；请关闭缓冲模式或切换更低清晰度',
          { value: Math.round(MAX_BUFFER_TOTAL_BYTES / 1024 / 1024) }
        )
      )
    }
    // 只清理自己写入的条目；下载失败时没有写入，删除会误伤并发任务刚写好的缓存
    if (writeAttempted) {
      await deleteCacheEntry(cacheKey).catch(() => {
        /* 清理失败不影响错误上抛 */
      })
    }
    throw err
  } finally {
    externalSignal?.removeEventListener('abort', forwardAbort)
  }
}

export { DownloadError, UrlExpiredError, DownloadAbortedError }
