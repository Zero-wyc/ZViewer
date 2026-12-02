/**
 * 歌曲自定义视频背景：localStorage 按 songId 保存 B站 视频关联
 * 视频背景只是视觉增强，各客户端独立，不经房间同步
 * 存储 zcontrol:music-video-map → { [songId]: MusicVideoBinding }
 * 写入后派发 zcontrol:music-video-map-change，useMusicVideoBackground 据此重解析
 */

export interface MusicVideoBinding {
  /** B站 视频 BV 号 */
  bvid: string
  /** 选定的分 P cid（单 P 视频为该视频 cid） */
  cid: number
  /** 视频标题（元信息展示用） */
  title?: string
  /** 封面 URL */
  cover?: string
  /** UP 主 */
  upName?: string
}

const STORAGE_KEY = 'zcontrol:music-video-map'
const CHANGE_EVENT = 'zcontrol:music-video-map-change'

/** 解析结果缓存，保证 getMusicVideo 的快照引用稳定供 useSyncExternalStore 使用 */
let cachedMap: Record<string, MusicVideoBinding> | null = null

function readAll(): Record<string, MusicVideoBinding> {
  if (cachedMap) return cachedMap
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) {
        cachedMap = parsed as Record<string, MusicVideoBinding>
        return cachedMap
      }
    }
  } catch {
    // localStorage 不可用时返回空表
  }
  cachedMap = {}
  return cachedMap
}

function writeAll(map: Record<string, MusicVideoBinding>): void {
  cachedMap = map
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // 隐私模式下写入失败，仅本次会话内有效
  }
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

/** 读取某首歌曲的视频关联（无关联时 null） */
export function getMusicVideo(songId: number): MusicVideoBinding | null {
  return readAll()[String(songId)] ?? null
}

/** 写入/更新某首歌曲的视频关联 */
export function setMusicVideo(
  songId: number,
  binding: MusicVideoBinding
): void {
  const map = readAll()
  map[String(songId)] = binding
  writeAll(map)
}

/** 解除某首歌曲的视频关联 */
export function removeMusicVideo(songId: number): void {
  const map = readAll()
  if (map[String(songId)] === undefined) return
  delete map[String(songId)]
  writeAll(map)
}

/** 订阅关联变化（写入时触发；返回退订函数） */
export function subscribeMusicVideo(cb: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, cb)
  window.addEventListener('storage', cb)
  return () => {
    window.removeEventListener(CHANGE_EVENT, cb)
    window.removeEventListener('storage', cb)
  }
}
