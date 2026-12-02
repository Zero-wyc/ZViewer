/**
 * 提示条生命周期：5s 后回调 dismiss，退场动画 300ms 结束才真正清空
 * 渲染入口用 noticeView（退场期保留文案），是否渲染由 notice || noticeLeaving 决定
 */
import { useEffect, useState } from 'react'
import { SYNC_NOTICE_AUTO_DISMISS_MS } from '../constants'

/** 退场动画时长（毫秒）：与 zen-notice-leave 动画时长对齐 */
const NOTICE_LEAVE_MS = 300

export type NoticeKind = 'info' | 'approval'

export interface NoticeView {
  text: string
  kind: NoticeKind
}

export interface UseNoticeToastOptions {
  /** 当前提示文案（null = 无提示） */
  notice: string | null
  /** 提示类型：信息类 / 需要房主审批的控制申请 */
  noticeKind: NoticeKind
  /** 到点自动关闭的回调（透出给调用方清除自己的 state） */
  dismiss: () => void
}

export function useNoticeToast({
  notice,
  noticeKind,
  dismiss,
}: UseNoticeToastOptions) {
  const [noticeView, setNoticeView] = useState<NoticeView | null>(null)
  const [noticeLeaving, setNoticeLeaving] = useState(false)

  if (notice) {
    if (
      noticeLeaving ||
      noticeView?.text !== notice ||
      noticeView?.kind !== noticeKind
    ) {
      setNoticeView({ text: notice, kind: noticeKind })
      setNoticeLeaving(false)
    }
  } else if (noticeView && !noticeLeaving) {
    setNoticeLeaving(true)
  }

  useEffect(() => {
    if (!noticeLeaving) return
    const timer = setTimeout(() => {
      setNoticeLeaving(false)
      setNoticeView(null)
    }, NOTICE_LEAVE_MS)
    return () => clearTimeout(timer)
  }, [noticeLeaving])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(dismiss, SYNC_NOTICE_AUTO_DISMISS_MS)
    return () => clearTimeout(timer)
  }, [notice, dismiss])

  return { noticeView, noticeLeaving }
}
