/**
 * GitHub URL 的 CDN 代理：github.com、raw.githubusercontent.com、api.github.com 的请求
 * 改写为 gh-proxy.com 前缀式代理，非 GitHub 地址原样返回
 */

export const GITHUB_CDN_BASE = 'https://gh-proxy.com'

export function proxyGitHubUrl(url: string): string {
  if (!url || typeof url !== 'string') return url

  if (url.startsWith('https://github.com/')) {
    return `${GITHUB_CDN_BASE}/${url}`
  }

  if (url.startsWith('https://raw.githubusercontent.com/')) {
    return `${GITHUB_CDN_BASE}/${url}`
  }

  if (url.startsWith('https://api.github.com/')) {
    return `${GITHUB_CDN_BASE}/${url}`
  }

  return url
}

/** 批量转换 URL 列表 */
export function proxyGitHubUrls(urls: string[]): string[] {
  return urls.map(proxyGitHubUrl)
}
