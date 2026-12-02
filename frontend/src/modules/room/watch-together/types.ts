/** 一起看跨组件共享类型：Panel 创建插槽，Core 消费，避免双向依赖 */

/** ArtPlayer 插槽集合：Core 通过 createPortal 向其中渲染组件 */
export interface ArtSlots {
  /** 弹幕图层根（art layer） */
  danmakuRoot: HTMLDivElement
  /** 覆盖层根（加载动画，art layer） */
  overlayRoot: HTMLDivElement
  /** 浮动面板根（设置 / 空源占位，append 到 $player） */
  panelRoot: HTMLDivElement
}
