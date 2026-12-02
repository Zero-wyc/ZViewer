/** 共享会话交给界面的视图状态：谁在播、停没停、能否显示、是否提示降档 */

/** 观众侧的状态。页面只用它决定遮罩文案与重试按钮。 */
export interface ViewerSessionState {
  joined: boolean
  /** 房主正在共享。 */
  sharing: boolean
  /** 房主暂停了画面（观众保留最后一帧）。 */
  paused: boolean
  /** 路由已提交，可以显示画面。 */
  active: boolean
  /** 正在自动恢复。 */
  recovering: boolean
  /** 恢复预算耗尽，需要用户点重试。 */
  exhausted: boolean
  hasVideo: boolean
  /** 媒体是否经服务端中继（false = 与房主直连）。 */
  relay: boolean
  error: string | null
}

/** 自动降档后要告诉用户的新档位。 */
export interface AutoDowngradeNotice {
  width: number
  height: number
  frameRate: number
}
