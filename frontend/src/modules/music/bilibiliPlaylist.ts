import {
  getBilibiliVideoView,
  type BilibiliVideoItem,
  type BilibiliVideoViewInfo,
} from '@/modules/bilibili/bilibiliApi'
import type { MusicQueueItem } from './types'
import { portableMusicCoverUrl } from './utils/neteaseImage'
import {
  normalizeBiliPages,
  pickBiliPartMeta,
  type BiliPartMeta,
} from './utils/biliPartName'
import { t } from '@/i18n'

/**
 * 视频详情短缓存：按 bvid 合并并发请求，缓存 10 分钟
 * 失败立即剔除，交给下一次调用重试
 */
const VIEW_CACHE_TTL_MS = 10 * 60 * 1000
const viewCache = new Map<
  string,
  { at: number; promise: Promise<BilibiliVideoViewInfo> }
>()

export function loadBilibiliView(bvid: string): Promise<BilibiliVideoViewInfo> {
  const now = Date.now()
  const hit = viewCache.get(bvid)
  if (hit && now - hit.at < VIEW_CACHE_TTL_MS) return hit.promise
  const promise = getBilibiliVideoView(bvid)
  viewCache.set(bvid, { at: now, promise })
  void promise.catch(() => {
    if (viewCache.get(bvid)?.promise === promise) viewCache.delete(bvid)
  })
  return promise
}

/**
 * 解析条目曲名：多分P 用分P名
 *
 * 供只有视频级信息（bvid/cid/标题）的入队路径使用，取不到详情时回退标题
 */
export async function resolveBiliPartMeta(
  bvid: string,
  cid: number | null | undefined,
  fallbackTitle: string
): Promise<BiliPartMeta> {
  try {
    return pickBiliPartMeta(await loadBilibiliView(bvid), cid, fallbackTitle)
  } catch {
    return { name: fallbackTitle, album: '', durationSec: 0, multiPart: false }
  }
}

/**
 * 把一支 BV 展开成一首歌对应一个分P的队列条目
 * 命名与时长统一走 pickBiliPartMeta，这里只归一化分P列表并组装字段
 */
export function expandBilibiliParts(
  item: BilibiliVideoItem,
  view: BilibiliVideoViewInfo
): MusicQueueItem[] {
  const pages = normalizeBiliPages(view)
  if (!pages.length && (view.cid || item.cid))
    pages.push({
      page: 1,
      cid: view.cid || item.cid!,
      part: item.title,
      duration: view.duration,
    })
  if (!pages.length) throw new Error(t('没有找到可播放的分P'))
  return pages.map((page, index) => {
    const meta = pickBiliPartMeta(view, page.cid, item.title, pages)
    return {
      id: -1,
      roomId: '',
      songId: 0,
      name: meta.name,
      artist: view.upName || item.upName || t('哔哩哔哩'),
      album: meta.album,
      cover: portableMusicCoverUrl(view.pic || item.pic),
      durationMs: Math.round(Math.max(0, meta.durationSec) * 1000),
      vip: false,
      order: index,
      addedBy: '',
      biliBvid: item.bvid,
      biliCid: page.cid,
    }
  })
}

export async function loadBilibiliParts(
  item: BilibiliVideoItem
): Promise<MusicQueueItem[]> {
  return expandBilibiliParts(item, await loadBilibiliView(item.bvid))
}

/** Append in order; only start after the first acknowledged queue write. */
export async function enqueueBilibiliParts(
  tracks: readonly MusicQueueItem[],
  deps: {
    enqueue: (track: MusicQueueItem) => Promise<void>
    isCurrent: () => boolean
    play?: (track: MusicQueueItem) => void
  }
): Promise<void> {
  for (let index = 0; index < tracks.length; index++) {
    if (!deps.isCurrent()) return
    await deps.enqueue(tracks[index])
    if (!deps.isCurrent()) return
    if (index === 0) deps.play?.(tracks[index])
  }
}
