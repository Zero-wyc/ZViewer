/**
 * HLS m3u8 广告分片过滤
 *
 * 采集站（CMS）的 m3u8 常把广告分片（异 CDN 域名、路径含 ad/banner/promo）
 * 注入正片列表；这里在 hls.js 解析前重写播放列表文本剔除它们。
 * 只对 CMS 代理 URL（/api/stream/cms/proxy）生效，B站与挂载直链不过滤，
 * 避免误伤合法的多 CDN 分发。
 * 剔除规则：URL 特征命中广告模式；正片主域 ≥10 片时，只出现
 * ≤ max(2, 10%) 片的外部域整体剔除；分片总数 < 8 的清单不过滤。
 */

/** 广告 URL 特征（host 或 path 命中即剔除） */
const AD_URL_PATTERN =
  /(?:^|[/._-])ads?(?:[/._-]|$)|adcdn|adservice|banner|promo(?:te|tional)?|cupid\.|cnzz|umeng|analytics|appsflyer|\/gg\/|guanggao|adview|admaster|intsig/i

/** endpoint 形如 …/api/stream/cms/proxy 时为 CMS 代理 */
export function isCmsProxyEndpoint(endpoint: string): boolean {
  return /\/api\/stream\/cms\/proxy$/.test(endpoint)
}

/** 解析分片 URI 的 host；相对路径按播放列表 URL 解析，失败返回 null */
function resolveHost(uri: string, baseUrl: string): string | null {
  try {
    return new URL(uri, baseUrl).host
  } catch {
    return null
  }
}

/**
 * 过滤 m3u8 播放列表中的广告分片
 *
 * @param manifest 播放列表文本，以 #EXTM3U 开头
 * @param baseUrl 播放列表自身 URL，相对分片按此解析
 * @returns 过滤后的文本；未剔除任何分片时原样返回
 */
export function filterM3u8AdSegments(
  manifest: string,
  baseUrl: string
): string {
  if (!manifest.startsWith('#EXTM3U')) return manifest

  const lines = manifest.split('\n')
  const playlistHost = resolveHost('.', baseUrl)

  interface Segment {
    extinfIdx: number
    uriIdx: number
    uri: string
    host: string | null
  }
  const segments: Segment[] = []
  let pendingExtinfIdx = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('#EXTINF')) {
      pendingExtinfIdx = i
      continue
    }
    if (!line || line.startsWith('#')) continue
    if (pendingExtinfIdx >= 0) {
      segments.push({
        extinfIdx: pendingExtinfIdx,
        uriIdx: i,
        uri: line,
        host: resolveHost(line, baseUrl),
      })
      pendingExtinfIdx = -1
    }
  }

  // 分片太少的清单不过滤
  if (segments.length < 8) return manifest

  const baseHost = playlistHost
  // 与播放列表同 host 的分片数
  const baseCount = segments.filter((s) => s.host === baseHost).length
  // 外部 host → 分片数
  const foreignCounts = new Map<string, number>()
  for (const s of segments) {
    if (s.host && s.host !== baseHost) {
      foreignCounts.set(s.host, (foreignCounts.get(s.host) ?? 0) + 1)
    }
  }

  const dropped = new Set<number>()
  for (const s of segments) {
    // URL 特征命中
    if (AD_URL_PATTERN.test(s.uri)) {
      dropped.add(s.extinfIdx)
      continue
    }
    // 主域分片足够多时，少量外部域分片视为注入
    if (
      s.host &&
      s.host !== baseHost &&
      baseCount >= 10 &&
      (foreignCounts.get(s.host) ?? 0) <=
        Math.max(2, Math.floor(segments.length * 0.1))
    ) {
      dropped.add(s.extinfIdx)
    }
  }

  if (dropped.size === 0) return manifest

  // 剔除被标记分片的 EXTINF 行、URI 行及两者之间的辅助标签
  // #EXT-X-DISCONTINUITY 位于 EXTINF 之前，保留
  const uriIdxDropped = new Set(
    segments.filter((s) => dropped.has(s.extinfIdx)).map((s) => s.uriIdx)
  )
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (dropped.has(i) || uriIdxDropped.has(i)) continue
    // 辅助行随所属分片一并剔除
    const owner = segments.find(
      (s) => i > s.extinfIdx && i < s.uriIdx && dropped.has(s.extinfIdx)
    )
    if (owner) continue
    out.push(lines[i])
  }

  console.log(
    `[hls-ad-filter] 剔除 ${dropped.size}/${segments.length} 个疑似广告分片 (base=${baseHost})`
  )
  return out.join('\n')
}
