/**
 * Twitch 直播间链接识别。
 *
 * 地址形态：
 * - https://www.twitch.tv/shroud
 * - https://twitch.tv/shroud
 * - https://m.twitch.tv/shroud（移动端）
 * - https://www.twitch.tv/shroud?referrer=raid
 *
 * 与后端 internal/twitch/live.go 的 ExtractLogin 保持同一套规则：
 * 只认主页形态，directory / videos / clips 一律不认（第一版不支持录播与剪辑）。
 */

const TWITCH_HOSTS = new Set(['twitch.tv', 'www.twitch.tv', 'm.twitch.tv'])

const LOGIN_PATTERN = /^[A-Za-z0-9_]{1,25}$/

/** twitch.tv 上不是频道名的首段路径 */
const RESERVED_PATHS = new Set([
  'directory',
  'videos',
  'search',
  'settings',
  'subscriptions',
  'inventory',
  'wallet',
  'drops',
  'friends',
  'turbo',
  'downloads',
  'jobs',
  'store',
  'p',
  'login',
  'signup',
  'download',
  'creatorcamp',
  'legal',
  'privacy',
  'about',
])

/** 从输入提取频道名；裸频道名（shroud）也接受，非直播间返回空串 */
export function extractTwitchLogin(input: string): string {
  const trimmed = (input || '').trim()
  if (!trimmed) return ''

  // 裸频道名：表单里直接粘贴用户名是常见操作
  if (!trimmed.includes('/') && LOGIN_PATTERN.test(trimmed)) {
    return RESERVED_PATHS.has(trimmed.toLowerCase()) ? '' : trimmed
  }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return ''
  }
  if (!TWITCH_HOSTS.has(url.hostname.toLowerCase())) return ''

  const segments = url.pathname.replace(/^\/+|\/+$/g, '').split('/')
  const login = segments[0] || ''
  if (!login || RESERVED_PATHS.has(login.toLowerCase())) return ''
  if (!LOGIN_PATTERN.test(login)) return ''
  return login
}

/**
 * 是否为 Twitch 直播间链接。
 *
 * 只认完整 URL（不接受裸频道名）：这个判定用于「影片是不是直播」，
 * 裸词会误伤普通文件名/直链。
 */
export function isTwitchLiveUrl(input: string): boolean {
  const trimmed = (input || '').trim()
  if (!trimmed.includes('/')) return false
  return extractTwitchLogin(trimmed) !== ''
}

/** 频道名对应的规范链接（添加影片时落库用） */
export function twitchLiveUrl(login: string): string {
  return `https://www.twitch.tv/${login}`
}

/** Twitch 录播 id 是纯数字 */
const VOD_ID_PATTERN = /^\d{1,20}$/

/**
 * 从录播链接提取 vodID，非录播返回空串。
 *
 * 只认 twitch.tv/videos/<数字>（可带 ?t= 查询串）；裸数字也接受，
 * 与后端 internal/twitch/browse.go 的 ExtractVOD 保持同一套规则。
 */
export function extractTwitchVodId(input: string): string {
  const trimmed = (input || '').trim()
  if (!trimmed) return ''
  if (!trimmed.includes('/') && VOD_ID_PATTERN.test(trimmed)) return trimmed

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return ''
  }
  if (!TWITCH_HOSTS.has(url.hostname.toLowerCase())) return ''
  const segments = url.pathname.replace(/^\/+|\/+$/g, '').split('/')
  if (segments.length < 2 || segments[0].toLowerCase() !== 'videos') return ''
  return VOD_ID_PATTERN.test(segments[1]) ? segments[1] : ''
}

/** 录播对应的规范链接 */
export function twitchVodUrl(vodId: string): string {
  return `https://www.twitch.tv/videos/${vodId}`
}

/** 是否为 Twitch 录播链接 */
export function isTwitchVodUrl(input: string): boolean {
  const trimmed = (input || '').trim()
  if (!trimmed.includes('/')) return false
  return extractTwitchVodId(trimmed) !== ''
}
