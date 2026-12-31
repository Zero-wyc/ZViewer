/**
 * B站多 P 影片解析目标推导：显式 page / 影片 cid / currentPage 三者
 * 在切 P、重新加载与解析缓存之间必须得到同一个目标分 P，
 * 否则会解析到第 1 P（时长与内容都变成第 1 P，常见表现为「视频只有 2 分钟」）。
 */

export interface ResolveTargetMovie {
  cid?: number
  currentPage?: number
  pages?: Array<{ page: number; cid: number }>
}

export function positivePage(
  value: number | null | undefined
): number | undefined {
  return value != null && Number.isFinite(value) && value > 0
    ? value
    : undefined
}

/** 当前分 P 序号：显式 page > movie.cid 在 pages 中的序号 > movie.currentPage */
export function resolveMovieTargetPage(
  movie: ResolveTargetMovie,
  explicitPage?: number
): number | undefined {
  const explicit = positivePage(explicitPage)
  if (explicit != null) return explicit
  if (movie.cid != null) {
    const matched = movie.pages?.find((p) => p.cid === movie.cid)
    if (matched) {
      const page = positivePage(matched.page)
      if (page != null) return page
    }
  }
  return positivePage(movie.currentPage)
}

/** 显式 page 与影片记录 cid 对应的分 P 不一致（或 cid 已不在 pages）时，不能沿用旧分 P 的 cid */
export function resolveMovieTargetCid(
  movie: ResolveTargetMovie,
  explicitPage?: number
): number | undefined {
  if (movie.cid == null) return undefined
  const explicit = positivePage(explicitPage)
  const pages = movie.pages
  if (pages && pages.length > 0) {
    const matched = pages.find((p) => p.cid === movie.cid)
    if (!matched) return undefined
    const cidPage = positivePage(matched.page)
    if (explicit != null && cidPage != null && cidPage !== explicit) {
      return undefined
    }
  }
  return movie.cid
}
