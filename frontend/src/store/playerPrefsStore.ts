import { create } from 'zustand'
import { persist } from 'zustand/middleware'

/** 评论区侧边栏「双击控制键」热键选项 */
export type CommentDockHotkey = 'off' | 'ctrl' | 'alt' | 'shift'

interface PlayerPrefsState {
  /**
   * 双击控制键开关全屏评论区侧边栏
   *
   * 'off' 为关闭快捷键，仅靠鼠标移到屏幕右缘触发
   */
  commentDockHotkey: CommentDockHotkey
  setCommentDockHotkey: (key: CommentDockHotkey) => void
  /**
   * 鼠标移到屏幕右缘自动唤出评论区侧边栏
   *
   * 关闭后只能靠双击快捷键，避免误触发
   */
  commentDockEdgeHover: boolean
  setCommentDockEdgeHover: (enabled: boolean) => void
}

/**
 * 播放器本地偏好，跨房间持久化，不参与同步
 *
 * 弹幕样式属于 danmakuStore，这里只放播放器交互偏好
 */
export const usePlayerPrefsStore = create<PlayerPrefsState>()(
  persist(
    (set) => ({
      commentDockHotkey: 'off',
      setCommentDockHotkey: (commentDockHotkey) => set({ commentDockHotkey }),
      commentDockEdgeHover: true,
      setCommentDockEdgeHover: (commentDockEdgeHover) =>
        set({ commentDockEdgeHover }),
    }),
    { name: 'player-prefs-storage', version: 1 }
  )
)
