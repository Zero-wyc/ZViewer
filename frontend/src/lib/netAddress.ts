/** 访问地址可达范围分类；本机 / 局域网地址分享出去他人不可达 */

export type AddressScope = 'loopback' | 'lan' | 'public'

/** 常见的局域网域名后缀（mDNS / 家用网关） */
const LAN_SUFFIXES = [
  '.local',
  '.lan',
  '.internal',
  '.localdomain',
  '.home.arpa',
]

/** 解析点分 IPv4，非法返回 null */
function classifyIpv4(host: string): AddressScope | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    nums.push(n)
  }
  const [a, b] = nums
  if (a === 0 || a === 127) return 'loopback'
  if (a === 10) return 'lan'
  if (a === 192 && b === 168) return 'lan'
  if (a === 172 && b >= 16 && b <= 31) return 'lan'
  if (a === 169 && b === 254) return 'lan' // link-local
  if (a === 100 && b >= 64 && b <= 127) return 'lan' // CGNAT
  return 'public'
}

/** 解析 IPv6（已去掉方括号），非法/非 IPv6 返回 null */
function classifyIpv6(host: string): AddressScope | null {
  if (!host.includes(':')) return null

  // IPv4-mapped / IPv4-compatible：::ffff:192.168.1.2
  const mapped = /:(?:\d{1,3}(?:\.\d{1,3}){3})$/.exec(host)
  if (mapped) {
    const v4 = classifyIpv4(mapped[0].slice(1))
    if (v4) return v4
  }

  if (host === '::' || host === '::1') return 'loopback'
  // fc00::/7 唯一本地地址（fc / fd 开头）
  if (/^f[cd][0-9a-f]{0,2}:/.test(host)) return 'lan'
  // fe80::/10 链路本地地址
  if (/^fe[89ab][0-9a-f]{0,2}:/.test(host)) return 'lan'
  return 'public'
}

/** 主机可达范围：loopback（本机）、lan（局域网）、public（公网） */
export function getAddressScope(hostname: string): AddressScope {
  let host = hostname.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  host = host.replace(/\.$/, '')

  // 空主机名（file:// 等）按 loopback 处理
  if (!host) return 'loopback'
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback'

  const v4 = classifyIpv4(host)
  if (v4) return v4
  const v6 = classifyIpv6(host)
  if (v6) return v6

  if (LAN_SUFFIXES.some((suffix) => host.endsWith(suffix))) return 'lan'
  // 单标签主机名视为局域网机器名，如 http://nas:3000
  if (!host.includes('.')) return 'lan'
  return 'public'
}

/** 主机名是否本机或仅局域网可达 */
export function isIntranetHost(hostname: string): boolean {
  return getAddressScope(hostname) !== 'public'
}

/** 当前页面是否通过本机 / 局域网地址打开 */
export function isIntranetLocation(): boolean {
  if (typeof window === 'undefined') return false
  return isIntranetHost(window.location.hostname)
}
