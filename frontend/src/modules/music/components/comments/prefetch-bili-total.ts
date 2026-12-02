import { fetchBiliComments } from '@/modules/bilibili/bilibiliApi'
import { hasCommentTotal, setCommentTotal } from './comment-total-cache'

/** 预取 B站 评论总数写入缓存，供播放器评论徽章使用；已缓存则跳过 */
export async function prefetchBiliCommentTotal(bvid: string): Promise<void> {
  if (!bvid || hasCommentTotal(`bili:${bvid}`)) return
  try {
    const page = await fetchBiliComments(bvid, '2', 0)
    setCommentTotal(`bili:${bvid}`, page.total)
  } catch {}
}
