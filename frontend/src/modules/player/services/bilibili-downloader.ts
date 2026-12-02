/**
 * B站 m4s 流下载器（缓冲模式专用）
 * 走服务器代理注入 Referer/Origin 绕过 CDN 防盗链，带 credentials 复用登录态
 * ReadableStream 流式读取，每 1MB 回调一次进度；失败抛 DownloadError / UrlExpiredError / DownloadAbortedError
 */

import { resolveProxyUrl } from './url-proxy'
import { t } from '@/i18n'

/** 下载进度回调签名 */
export type ProgressCallback = (
  downloadedBytes: number,
  totalBytes: number
) => void

export class DownloadError extends Error {
  statusCode?: number

  constructor(message: string, statusCode?: number) {
    super(message)
    this.name = 'DownloadError'
    this.statusCode = statusCode
  }
}

export class UrlExpiredError extends DownloadError {
  constructor(message: string) {
    super(message, 403)
    this.name = 'UrlExpiredError'
  }
}

export class DownloadAbortedError extends DownloadError {
  constructor() {
    super(t('下载已取消'))
    this.name = 'DownloadAbortedError'
  }
}

/** 进度回调节流间隔，避免每个 chunk 都触发回调 */
const PROGRESS_THROTTLE_BYTES = 1024 * 1024 // 每下载 1MB 触发一次

/**
 * 下载单个 m4s 流到 Blob，通过服务器代理绕过防盗链
 *
 * @param originalUrl B站 m4s 原始 URL（含 deadline 签名）
 * @param onProgress 进度回调（已下载字节数, 总字节数）
 * @param signal 取消下载
 */
export async function downloadM4sStream(
  originalUrl: string,
  onProgress?: ProgressCallback,
  signal?: AbortSignal
): Promise<Blob> {
  // 浏览器无法设置 Referer（forbidden header），走代理注入 Referer/Origin 绕防盗链
  const proxyUrl = resolveProxyUrl(originalUrl, undefined, 'dash')

  const response = await fetch(proxyUrl, {
    credentials: 'include',
    signal,
  })

  if (!response.ok) {
    if (response.status === 403 || response.status === 410) {
      throw new UrlExpiredError(
        t('B站 URL 已过期或被拒绝（HTTP {{status}}），请重新解析', {
          status: response.status,
        })
      )
    }
    throw new DownloadError(
      t('下载失败: HTTP {{status}} {{statusText}}', {
        status: response.status,
        statusText: response.statusText,
      }),
      response.status
    )
  }

  // B站 CDN 通常返回 Content-Length
  const contentLength = response.headers.get('Content-Length')
  const totalBytes = contentLength ? parseInt(contentLength, 10) : 0

  if (!response.body) {
    // 无 stream API 时直接 arrayBuffer，一次性读入内存
    const buf = await response.arrayBuffer()
    onProgress?.(buf.byteLength, buf.byteLength)
    return new Blob([buf], { type: 'video/mp4' })
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let downloadedBytes = 0
  let lastProgressBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue

      chunks.push(value)
      downloadedBytes += value.byteLength

      // 每累计 1MB 上报一次
      if (
        onProgress &&
        downloadedBytes - lastProgressBytes >= PROGRESS_THROTTLE_BYTES
      ) {
        onProgress(downloadedBytes, totalBytes)
        lastProgressBytes = downloadedBytes
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      throw new DownloadAbortedError()
    }
    throw new DownloadError(
      t('流式下载失败: {{value}}', {
        value: err instanceof Error ? err.message : String(err),
      })
    )
  }

  onProgress?.(downloadedBytes, totalBytes || downloadedBytes)

  // 用 Uint8Array[] 合并，避免大 Blob 拼接的性能问题
  return new Blob(chunks as BlobPart[], { type: 'video/mp4' })
}

/**
 * 并行下载 B站 DASH video + audio 流，进度按两者之和上报
 * 任一流失败抛出对应错误，调用方决定是否清理已成功的另一流
 *
 * @param videoUrl 视频 m4s URL
 * @param audioUrl 音频 m4s URL
 * @param onProgress 总进度回调
 * @param signal 取消下载
 */
export async function downloadBilibiliDashStreams(
  videoUrl: string,
  audioUrl: string,
  onProgress?: ProgressCallback,
  signal?: AbortSignal
): Promise<{
  videoBlob: Blob
  audioBlob: Blob
  totalBytes: number
}> {
  // 预查询总大小，用于进度百分比
  const [videoSize, audioSize] = await Promise.all([
    queryContentSize(videoUrl, signal),
    queryContentSize(audioUrl, signal),
  ])
  const totalBytes = videoSize + audioSize

  console.log(
    `[bilibili-downloader] 总大小: video=${(videoSize / 1024 / 1024).toFixed(1)}MB, ` +
      `audio=${(audioSize / 1024 / 1024).toFixed(1)}MB, ` +
      `total=${(totalBytes / 1024 / 1024).toFixed(1)}MB`
  )

  // 两个流共享进度
  let videoDownloaded = 0
  let audioDownloaded = 0

  const reportProgress = () => {
    onProgress?.(videoDownloaded + audioDownloaded, totalBytes)
  }

  const [videoResult, audioResult] = await Promise.all([
    downloadM4sStream(
      videoUrl,
      (d) => {
        videoDownloaded = d
        reportProgress()
      },
      signal
    ),
    downloadM4sStream(
      audioUrl,
      (d) => {
        audioDownloaded = d
        reportProgress()
      },
      signal
    ),
  ])

  return {
    videoBlob: videoResult,
    audioBlob: audioResult,
    totalBytes,
  }
}

/** 用 HEAD 查询 Content-Length，失败返回 0 表示大小未知 */
async function queryContentSize(
  url: string,
  signal?: AbortSignal
): Promise<number> {
  try {
    const proxyUrl = resolveProxyUrl(url, undefined, 'dash')
    const response = await fetch(proxyUrl, {
      method: 'HEAD',
      credentials: 'include',
      signal,
    })
    const contentLength = response.headers.get('Content-Length')
    return contentLength ? parseInt(contentLength, 10) : 0
  } catch {
    return 0
  }
}
