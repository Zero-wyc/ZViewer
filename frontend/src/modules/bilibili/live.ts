/**
 * B站 直播间链接识别：只认路径首段是房间号，或 blanc/h5/blackboard 前缀。
 * 不做任意数字匹配，避免把 www.bilibili.com/video/123 误判。
 * 与后端 liveRoomPattern 同规则
 */
const LIVE_ROOM_PATH = /^\/(?:(?:blanc|h5|blackboard)\/)?(\d{1,10})(?:\/|$)/i

/** 从直播间链接提取房间号；非直播间链接返回 0。 */
export function extractLiveRoomId(input: string): number {
  const trimmed = (input || '').trim()
  if (!trimmed) return 0
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return 0
  }
  const host = url.hostname.toLowerCase()
  if (host !== 'live.bilibili.com' && !host.endsWith('.live.bilibili.com')) {
    return 0
  }
  const match = LIVE_ROOM_PATH.exec(url.pathname)
  if (!match) return 0
  const id = Number(match[1])
  return Number.isSafeInteger(id) && id > 0 ? id : 0
}

/** 是否为 B站 直播间链接。 */
export function isBilibiliLiveUrl(input: string): boolean {
  return extractLiveRoomId(input) > 0
}

/** 房间号对应的规范链接（添加影片时落库用，去掉 query 与短链）。 */
export function bilibiliLiveRoomUrl(roomId: number): string {
  return `https://live.bilibili.com/${roomId}`
}
