/**
 * B站 分P命名：一首歌常是一个多分P视频，分P名才是曲名
 * 规则：单P保留调用方标题；多P取 cid 对应分P名，part 为空时退化为「标题 · P<n>」；album 放视频标题
 */

/** 只声明用到的字段，不依赖 bilibiliApi 运行时 */
export interface BiliViewPageLike {
  page: number
  cid: number
  part?: string | null
  duration?: number
}

export interface BiliViewLike {
  title?: string | null
  /** 视频总时长（秒），仅单P时用作该P时长 */
  duration?: number | null
  pages?: BiliViewPageLike[] | null
}

export interface BiliPartMeta {
  /** 队列/播放器展示的曲名 */
  name: string
  /** 专辑位（多分P时是视频标题，单分P为空串） */
  album: string
  /** 分P时长（秒）；0 = 未知 */
  durationSec: number
  /** 是否多分P；多P时 durationSec 不能用视频总时长 */
  multiPart: boolean
}

/**
 * 归一化分P列表：剔除无效 cid、按 cid 去重、按 page 升序
 * 挑单曲与展开整集共用同一份列表，保证分P集合一致
 */
export function normalizeBiliPages(
  view: BiliViewLike | null | undefined
): BiliViewPageLike[] {
  const seen = new Set<number>()
  return (view?.pages || [])
    .filter((p) => {
      if (!Number.isSafeInteger(p.cid) || p.cid <= 0 || seen.has(p.cid)) {
        return false
      }
      seen.add(p.cid)
      return true
    })
    .slice()
    .sort((a, b) => a.page - b.page)
}

/**
 * 按 cid 从视频详情里挑分P名。
 *
 * @param view 视频详情（`/api/stream/bilibili/view` 的返回，可为空）
 * @param cid 目标分P的 cid（相关推荐给的是首P；0/缺省时取第一个有效分P）
 * @param fallbackTitle 拿不到分P信息时的标题（一般是视频标题）
 * @param normalized 已归一化的列表，展开整集时复用避免重复过滤排序
 */
export function pickBiliPartMeta(
  view: BiliViewLike | null | undefined,
  cid: number | null | undefined,
  fallbackTitle: string,
  normalized?: BiliViewPageLike[]
): BiliPartMeta {
  const title = (view?.title || '').trim()
  const pages = normalized ?? normalizeBiliPages(view)
  // 单P：视频标题即曲名，总时长即本曲时长
  if (pages.length <= 1) {
    const only = pages[0]
    const durationSec =
      only && typeof only.duration === 'number' && only.duration > 0
        ? only.duration
        : typeof view?.duration === 'number' && view.duration > 0
          ? view.duration
          : 0
    return { name: fallbackTitle, album: '', durationSec, multiPart: false }
  }
  const wanted =
    Number.isSafeInteger(cid) && (cid as number) > 0 ? (cid as number) : 0
  const target = wanted > 0 ? pages.find((p) => p.cid === wanted) : pages[0]
  if (!target) {
    // 多P但 cid 不在列表里（删P或推荐接口给旧 cid），不做猜测
    return {
      name: fallbackTitle,
      album: title,
      durationSec: 0,
      multiPart: true,
    }
  }
  const part = (target.part || '').trim()
  return {
    name: part || `${title || fallbackTitle} · P${target.page}`,
    album: title,
    durationSec:
      typeof target.duration === 'number' && target.duration > 0
        ? target.duration
        : 0,
    multiPart: true,
  }
}
