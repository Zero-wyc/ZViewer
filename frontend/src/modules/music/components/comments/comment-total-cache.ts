/**
 * 评论总数徽章缓存：网易云 / B站 面板写入，切换按钮与列表面板共读
 * targetKey 形如 song:<songId> 或 bili:<bvid>；写入后派发 COMMENT_TOTAL_EVENT
 */

/** targetKey → 评论总数 */
const commentTotalCache = new Map<string, number>()

/** 评论总数变更事件，切换按钮监听刷新徽章 */
export const COMMENT_TOTAL_EVENT = 'zviewer-comment-total'

/** 目标 key（song:<songId>） */
export function getCommentTargetKey(songId: number): string {
  return songId > 0 ? `song:${songId}` : ''
}

/** 读取已缓存的评论总数（未缓存返回 undefined） */
export function getCommentTotal(targetKey: string): number | undefined {
  return commentTotalCache.get(targetKey)
}

/** 万位缩写徽章文本，如 1.2w+ */
export function getCommentCountBadge(targetKey: string): string {
  const n = commentTotalCache.get(targetKey) ?? 0
  if (n >= 10_000) {
    return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')}w+`
  }
  return String(n)
}

/** 写入评论总数缓存并广播 */
export function setCommentTotal(targetKey: string, total: number): void {
  if (!targetKey) return
  commentTotalCache.set(targetKey, total)
  window.dispatchEvent(new CustomEvent(COMMENT_TOTAL_EVENT))
}

/** 徽章缓存是否已有该目标的评论总数（预取去重用） */
export function hasCommentTotal(targetKey: string): boolean {
  return commentTotalCache.has(targetKey)
}
