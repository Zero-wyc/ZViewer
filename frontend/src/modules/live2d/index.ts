// Live2D 模块的对外入口
//
// 只导出宿主组件，场景、渲染器与协议类型属于内部实现
// 要读谁在场用 store，不要直接摸 scene（高频可变对象）

export { RoomLive2DHost } from './components/RoomLive2DHost'
export type { RoomLive2DHostProps } from './components/RoomLive2DHost'
export { useLive2DStore } from './store/live2dStore'
