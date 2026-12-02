/** B站 视频评论区：热度首页 + 时间游标分页，游客仅开放前 3 条主楼；评论目标为 bili:<bvid> */
import { useCallback, useEffect, useRef, useState } from 'react'
import { message } from '@/components/ui/message'
import { writeTextToClipboard } from '@/hooks/useCopyToClipboard'
import { cn } from '@/lib/utils'
import { formatCountShort } from '@/lib/format'
import {
  fetchBiliComments,
  fetchBiliCommentReplies,
  type BiliCommentItem,
} from '@/modules/bilibili/bilibiliApi'
import {
  buildBilibiliImageProxyUrl,
  isBilibiliImageUrl,
} from '@/modules/movie-source/resolveSource'
import { FrameCorners, LIKE_PATH } from './comments/CommentChrome'
import { CommentsShell } from './comments/CommentsShell'
import {
  hasCommentTotal,
  setCommentTotal,
} from './comments/comment-total-cache'
import { formatCommentTimeFromSeconds } from './comments/format'
import { t } from '@/i18n'

/** 预取评论总数写入 commentTotalCache，供播放器评论徽章使用 */
export async function prefetchBiliCommentTotal(bvid: string): Promise<void> {
  if (!bvid || hasCommentTotal(`bili:${bvid}`)) return
  try {
    const page = await fetchBiliComments(bvid, '2', 0)
    setCommentTotal(`bili:${bvid}`, page.total)
  } catch {
  }
}

interface FloorState {
  expanded: boolean
  loading: boolean
  error: string
  items: BiliCommentItem[]
  total: number
  pn: number
}

const FLOOR_REPLY_LIMIT = 10
const COMMENTS_PREFETCH_PX = 200

/** 头像与表情图走后端代理，hdslb 直链会被 403 */
function proxyBiliImage(url: string): string {
  if (!url) {
    return 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
  }
  return isBilibiliImageUrl(url) ? buildBilibiliImageProxyUrl(url) : url
}

function BiliCommentText({
  text,
  emote,
  onCopy,
}: {
  text: string
  emote: Record<string, string>
  onCopy: (ok: boolean) => void
}) {
  const parts = text.split(/(\[[^[\]]{1,50}\])/g)
  return (
    <div
      className="ac-comment-text"
      onClick={() => {
        void writeTextToClipboard(text).then(onCopy)
      }}
    >
      {parts.map((part, i) => {
        const url = emote[part]
        if (url) {
          return (
            <img
              key={i}
              className="ac-emoji-img inline-block"
              src={proxyBiliImage(url)}
              alt={part}
              title={part}
              draggable={false}
              loading="lazy"
              decoding="async"
            />
          )
        }
        return part ? <span key={i}>{part}</span> : null
      })}
    </div>
  )
}

const onCommentCopy = (ok: boolean) =>
  ok
    ? message.success(t('评论已复制到剪贴板'))
    : message.error(t('复制失败，请手动选择文字复制'))

export function BiliCommentsPanel({ bvid }: { bvid: string }) {
  const [hotComments, setHotComments] = useState<BiliCommentItem[]>([])
  const [comments, setComments] = useState<BiliCommentItem[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [loginLimited, setLoginLimited] = useState(false)
  const [floorStates, setFloorStates] = useState<Record<string, FloorState>>({})
  const containerRef = useRef<HTMLDivElement | null>(null)
  const scrollRafRef = useRef<number | null>(null)

  const paginationRef = useRef({ next: 0, hasMore: false })
  const loadingRef = useRef(false)
  const targetKeyRef = useRef('')

  /** reset 并行拉热度与时间首页，否则按游标追加 */
  const fetchComments = useCallback(
    async (reset = false) => {
      if (!bvid) return
      if (loadingRef.current || (!reset && !paginationRef.current.hasMore))
        return
      loadingRef.current = true
      setLoading(true)
      try {
        if (reset) {
          const [latest, hot] = await Promise.allSettled([
            fetchBiliComments(bvid, '2', 0),
            fetchBiliComments(bvid, '3', 0),
          ])
          const latestRes = latest.status === 'fulfilled' ? latest.value : null
          const hotRes = hot.status === 'fulfilled' ? hot.value : null
          if (latestRes && latestRes.replies.length > 0) {
            setComments(latestRes.replies)
            setTotal(latestRes.total)
            setLoginLimited(latestRes.loginLimited)
            paginationRef.current = {
              next: latestRes.next ?? 0,
              hasMore: latestRes.next != null,
            }
            setHasMore(latestRes.next != null)
          } else if (latestRes) {
            // 时间页为空时展示热度评论
            setComments([])
            setTotal(latestRes.total)
            setLoginLimited(latestRes.loginLimited)
            paginationRef.current = { next: 0, hasMore: false }
            setHasMore(false)
          } else {
            setComments([])
            setTotal(0)
            setLoginLimited(false)
            paginationRef.current = { next: 0, hasMore: false }
            setHasMore(false)
          }
          setHotComments(hotRes?.replies ?? [])
        } else {
          const page = await fetchBiliComments(
            bvid,
            '2',
            paginationRef.current.next
          )
          const incoming = page.replies
          if (incoming.length > 0) {
            setComments((prev) => [...prev, ...incoming])
            setTotal(page.total)
            setLoginLimited(page.loginLimited)
          }
          const more = page.next != null && incoming.length > 0
          paginationRef.current = { next: page.next ?? 0, hasMore: more }
          setHasMore(more)
        }
      } catch (err) {
        console.error('[BiliCommentsPanel] 获取评论失败:', err)
        message.error(t('获取评论失败'))
      } finally {
        loadingRef.current = false
        setLoading(false)
      }
    },
    [bvid]
  )

  useEffect(() => {
    const targetKey = bvid ? `bili:${bvid}` : ''
    if (targetKey === targetKeyRef.current) return
    targetKeyRef.current = targetKey
    if (!targetKey) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 外部数据驱动（切视频清空面板）
      setComments([])
      setHotComments([])
      setFloorStates({})
      setTotal(0)
      setHasMore(false)
      setLoginLimited(false)
      paginationRef.current = { next: 0, hasMore: false }
      return
    }
    if (containerRef.current) containerRef.current.scrollTop = 0
    setCommentTotal(targetKey, 0)
    void fetchComments(true)
  }, [bvid, fetchComments])

  useEffect(() => {
    if (!bvid) return
    setCommentTotal(`bili:${bvid}`, total)
  }, [bvid, total])

  // 楼层回复每页 10 条，pn 为页码
  const loadFloorReplies = useCallback(
    async (
      comment: BiliCommentItem,
      snapshot: FloorState | undefined,
      pn: number
    ) => {
      const key = String(comment.rpid)
      if (snapshot?.loading) return
      if (pn === 1 && snapshot?.items.length) {
        setFloorStates((prev) => ({
          ...prev,
          [key]: { ...snapshot, expanded: true },
        }))
        return
      }
      setFloorStates((prev) => ({
        ...prev,
        [key]: {
          expanded: true,
          loading: true,
          error: '',
          items: snapshot?.items ?? [],
          total: snapshot?.total ?? comment.replyCount,
          pn,
        },
      }))
      try {
        const page = await fetchBiliCommentReplies(
          bvid,
          comment.rpid,
          pn,
          FLOOR_REPLY_LIMIT
        )
        setFloorStates((prev) => {
          const base = prev[key]
          const prevItems = pn === 1 ? [] : (base?.items ?? [])
          const seen = new Set(prevItems.map((i) => i.rpid))
          const merged = [
            ...prevItems,
            ...page.replies.filter((i) => !seen.has(i.rpid)),
          ]
          return {
            ...prev,
            [key]: {
              expanded: true,
              loading: false,
              error: '',
              items: merged,
              total: page.total,
              pn,
            },
          }
        })
      } catch (err) {
        console.error('[BiliCommentsPanel] 获取楼层回复失败:', err)
        setFloorStates((prev) => ({
          ...prev,
          [key]: {
            expanded: true,
            loading: false,
            error: t('回复加载失败，点击重试'),
            items: snapshot?.items ?? [],
            total: snapshot?.total ?? comment.replyCount,
            pn: snapshot?.pn ?? pn,
          },
        }))
      }
    },
    [bvid]
  )

  const toggleFloorReplies = useCallback(
    async (comment: BiliCommentItem) => {
      const key = String(comment.rpid)
      const state = floorStates[key]
      if (state?.expanded) {
        setFloorStates((prev) => ({
          ...prev,
          [key]: { ...state, expanded: false },
        }))
        return
      }
      if (state && state.items.length > 0) {
        setFloorStates((prev) => ({
          ...prev,
          [key]: { ...state, expanded: true },
        }))
        return
      }
      await loadFloorReplies(comment, state, 1)
    },
    [floorStates, loadFloorReplies]
  )

  const loadMoreFloorReplies = useCallback(
    async (comment: BiliCommentItem) => {
      const state = floorStates[String(comment.rpid)]
      if (!state || state.loading) return
      if (state.items.length >= state.total) return
      await loadFloorReplies(comment, state, state.pn + 1)
    },
    [floorStates, loadFloorReplies]
  )

  const retryFloorReplies = useCallback(
    async (comment: BiliCommentItem) => {
      const state = floorStates[String(comment.rpid)]
      await loadFloorReplies(comment, state, state?.pn ?? 1)
    },
    [floorStates, loadFloorReplies]
  )

  // 滚动用 rAF 节流，距底 200px 自动分页
  const handleCommentsScroll = () => {
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const el = containerRef.current
      if (!el) return
      if (loadingRef.current || !paginationRef.current.hasMore) return
      const dist = el.scrollHeight - (el.scrollTop + el.clientHeight)
      if (dist <= COMMENTS_PREFETCH_PX) void fetchComments(false)
    })
  }

  useEffect(() => {
    if (loading || !hasMore) return
    if (comments.length === 0 && hotComments.length === 0) return
    const el = containerRef.current
    if (!el) return
    const dist = el.scrollHeight - (el.scrollTop + el.clientHeight)
    if (dist > COMMENTS_PREFETCH_PX) return
    const timer = setTimeout(() => {
      void fetchComments(false)
    }, 0)
    return () => clearTimeout(timer)
  }, [loading, hasMore, comments, hotComments, bvid, fetchComments])

  return (
    <CommentsShell
      containerRef={containerRef}
      onScroll={handleCommentsScroll}
      headerExtra={
        loginLimited && (
          <div className="ac-login-prompt">
            <div className="ac-prompt-frame">
              <FrameCorners />
              <span className="ac-prompt-text">
                {t('LOGIN FOR FULL COMMENTS（游客仅前 3 条）')}
              </span>
            </div>
          </div>
        )
      }
      hotCount={hotComments.length}
      hot={hotComments.map((c) => (
        <BiliCard
          key={c.rpid}
          comment={c}
          isHot
          floorState={floorStates[String(c.rpid)]}
          onToggleFloor={toggleFloorReplies}
          onLoadMoreFloor={loadMoreFloorReplies}
          onRetryFloor={retryFloorReplies}
        />
      ))}
      total={total}
      listCount={comments.length}
      list={comments.map((c) => (
        <BiliCard
          key={c.rpid}
          comment={c}
          floorState={floorStates[String(c.rpid)]}
          onToggleFloor={toggleFloorReplies}
          onLoadMoreFloor={loadMoreFloorReplies}
          onRetryFloor={retryFloorReplies}
        />
      ))}
      loading={loading}
      hasMore={hasMore}
    />
  )
}

interface BiliCardProps {
  comment: BiliCommentItem
  isHot?: boolean
  floorState?: FloorState
  onToggleFloor: (comment: BiliCommentItem) => void
  onLoadMoreFloor: (comment: BiliCommentItem) => void
  onRetryFloor: (comment: BiliCommentItem) => void
}

function BiliCard({
  comment,
  isHot,
  floorState,
  onToggleFloor,
  onLoadMoreFloor,
  onRetryFloor,
}: BiliCardProps) {
  const replyCount = comment.replyCount
  return (
    <div className={cn('ac-comment-card relative', isHot && 'ac-hot-card')}>
      
      <div className="pointer-events-none absolute inset-0">
        <FrameCorners />
      </div>
      
      <div className="ac-comment-meta">
        <div className="ac-user-avatar">
          <img
            src={proxyBiliImage(comment.avatar)}
            alt={comment.name || t('匿名用户')}
            loading="lazy"
            decoding="async"
          />
          <div className="ac-avatar-frame" />
        </div>
        <div className="ac-user-info">
          <span className="ac-username">{comment.name || t('匿名用户')}</span>
          <span className="ac-timestamp">
            {formatCommentTimeFromSeconds(comment.time)}
            {comment.location ? ` · ${comment.location}` : ''}
          </span>
        </div>
      </div>
      
      <BiliCommentText
        text={comment.content}
        emote={comment.emote}
        onCopy={onCommentCopy}
      />
      {/* 点赞只读，暂不开放点赞与回复 */}
      <div className="ac-comment-controls">
        <div className="ac-control-item cursor-default">
          <svg viewBox="0 0 1024 1024" width={14} height={14}>
            <path d={LIKE_PATH} />
          </svg>
          <span className="ac-control-text">
            {comment.like > 0
              ? formatCountShort(comment.like, { style: 'letter' })
              : 'LIKE'}
          </span>
        </div>
      </div>
      
      {replyCount > 0 && (
        <div className="ac-floor-replies">
          <button
            type="button"
            className="ac-floor-toggle"
            onClick={() => onToggleFloor(comment)}
          >
            {!(floorState && floorState.expanded)
              ? t('展开{{replyCount}}条回复', { replyCount })
              : t('收起回复')}
          </button>
          {floorState && floorState.expanded && (
            <div className="ac-floor-panel">
              {floorState.items.length > 0 &&
                floorState.items.map((reply) => (
                  <div key={reply.rpid} className="ac-floor-item">
                    <div className="flex items-center gap-2">
                      <div className="ac-floor-avatar">
                        <img
                          src={proxyBiliImage(reply.avatar)}
                          alt={reply.name || t('匿名用户')}
                          loading="lazy"
                          decoding="async"
                        />
                      </div>
                      <div className="ac-floor-meta">
                        <span className="ac-floor-username">
                          {reply.name || t('匿名用户')}
                        </span>
                        <span className="ac-floor-time">
                          {formatCommentTimeFromSeconds(reply.time)}
                          {reply.location ? ` · ${reply.location}` : ''}
                        </span>
                      </div>
                    </div>
                    <div className="ac-floor-main">
                      <BiliCommentText
                        text={reply.content}
                        emote={reply.emote}
                        onCopy={onCommentCopy}
                      />
                      <div className="ac-floor-controls">
                        <div className="ac-floor-control-item cursor-default">
                          <svg viewBox="0 0 1024 1024" width={10} height={10}>
                            <path d={LIKE_PATH} />
                          </svg>
                          <span className="ac-control-text">
                            {reply.like > 0
                              ? formatCountShort(reply.like, {
                                  style: 'letter',
                                })
                              : 'LIKE'}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              {floorState.error && (
                <div
                  className="ac-floor-status ac-floor-error"
                  onClick={() => onRetryFloor(comment)}
                >
                  {floorState.error}
                </div>
              )}
              {!floorState.error &&
                !floorState.loading &&
                floorState.items.length === 0 && (
                  <div className="ac-floor-status">{t('暂无回复')}</div>
                )}
              {floorState.items.length < floorState.total && (
                <button
                  type="button"
                  className="ac-floor-more"
                  disabled={floorState.loading}
                  onClick={() => onLoadMoreFloor(comment)}
                >
                  {floorState.loading ? t('加载中...') : t('展开更多回复')}
                </button>
              )}
              {floorState.items.length >= floorState.total &&
                floorState.items.length > 0 && (
                  <div className="ac-floor-status">{t('已展示全部回复')}</div>
                )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
