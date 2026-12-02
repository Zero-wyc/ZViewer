import { create } from 'zustand'

/**
 * 全屏浮层宿主
 *
 * 语音聊天按钮渲染在 document.body 上：原生全屏只渲染 fullscreen 元素子树，
 * 按钮会消失；网页全屏时播放器舞台 fixed z-[100] 又会盖住 z-40 的按钮。
 * 播放器把舞台与控制栏可见性注册进来，浮层 portal 到舞台内部并随控制栏显隐。
 * 同一时刻只允许一个宿主，owner 用组件名区分，退出全屏时注销。
 */
interface FullscreenOverlayState {
  /** 当前宿主标识，退出时校验，避免误清别人的注册 */
  owner: string | null
  /** 宿主舞台元素，浮层 portal 的目标容器 */
  target: HTMLElement | null
  /** 宿主控制栏是否可见，浮层与之同步显隐 */
  controlBarVisible: boolean
  /**
   * 宿主控制栏实测高度，px，含内边距
   *
   * 窄屏按钮换行后整条可达 ~110px，固定偏移会被盖住，所以由播放器测量后写入
   */
  controlBarHeight: number
  /**
   * 全屏分屏评论区的占位尺寸，px：横屏左右分屏是宽度，竖屏上下分屏是高度
   *
   * 由 CommentSplit 实测写入，浮球据此让出右侧或底部偏移，仍贴在画面边框
   */
  commentPaneOrientation: 'side' | 'stacked' | null
  commentPaneSize: number
  publish: (owner: string, target: HTMLElement | null) => void
  setControlBarVisible: (visible: boolean) => void
  setControlBarHeight: (height: number) => void
  setCommentPane: (orientation: 'side' | 'stacked' | null, size: number) => void
  clear: (owner: string) => void
}

export const useFullscreenOverlayStore = create<FullscreenOverlayState>(
  (set, get) => ({
    owner: null,
    target: null,
    controlBarVisible: true,
    controlBarHeight: 0,
    commentPaneOrientation: null,
    commentPaneSize: 0,
    publish: (owner, target) => set({ owner, target }),
    setControlBarVisible: (visible) => set({ controlBarVisible: visible }),
    setControlBarHeight: (height) => {
      const next = Math.max(0, Math.round(height))
      if (get().controlBarHeight === next) return
      set({ controlBarHeight: next })
    },
    setCommentPane: (orientation, size) => {
      const nextOrientation = orientation == null ? null : orientation
      const nextSize =
        nextOrientation == null ? 0 : Math.max(0, Math.round(size))
      const current = get()
      if (
        current.commentPaneOrientation === nextOrientation &&
        current.commentPaneSize === nextSize
      ) {
        return
      }
      set({
        commentPaneOrientation: nextOrientation,
        commentPaneSize: nextSize,
      })
    },
    clear: (owner) => {
      if (get().owner !== owner) return
      set({
        owner: null,
        target: null,
        controlBarVisible: true,
        controlBarHeight: 0,
        commentPaneOrientation: null,
        commentPaneSize: 0,
      })
    },
  })
)
