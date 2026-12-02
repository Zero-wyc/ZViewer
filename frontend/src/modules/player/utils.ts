import { t } from '@/i18n'
/** 与具体引擎无关的视频元素工具 */

/** MediaError code → 用户可读文案：1 中断 / 2 网络 / 3 解码 / 4 源不支持 */
export function formatVideoLoadError(code?: number): string {
  switch (code) {
    case 1:
      return t('视频加载被中止')
    case 2:
      return t('网络错误：无法连接到源站，请检查网络或源站可达性')
    case 3:
      return t('解码失败：视频编码不受当前浏览器支持')
    case 4:
      return t(
        '源不可用：地址失效、无访问权限、格式不支持，或 HTTPS 页面无法直连 HTTP 源（混合内容限制）'
      )
    default:
      return t('未知媒体错误')
  }
}

/** 切换媒体源前重置 video：只能 removeAttribute('src') + load()，写空 src 会被 Firefox 当成无效 URI */
export function resetVideoElement(video: HTMLVideoElement): void {
  try {
    video.pause()
  } catch {
    // ignore
  }
  video.removeAttribute('src')
  video.load()
}

/** 等 metadata（readyState >= 1）；同时监听 error 与超时，避免 attach 队列卡死 */
export const METADATA_TIMEOUT_MS = 30_000

export function waitForMetadata(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= 1) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onLoaded)
      video.removeEventListener('error', onError)
      clearTimeout(timer)
    }
    const onLoaded = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(
        new Error(
          t('媒体加载失败（code={{value}}{{value2}}）', {
            value: video.error?.code ?? 'unknown',
            value2: video.error?.message ? `: ${video.error.message}` : '',
          })
        )
      )
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(t('等待媒体 metadata 超时（30s）')))
    }, METADATA_TIMEOUT_MS)

    video.addEventListener('loadedmetadata', onLoaded)
    video.addEventListener('error', onError)
  })
}
