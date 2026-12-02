/**
 * 房间关闭 / 断连时停止本机拉流，避免浏览器继续请求媒体分片。
 * RoomPage 监听 room-closed / disconnect 后 dispatch，播放器监听后停流
 */
export const ROOM_MEDIA_TEARDOWN_EVENT = 'zviewer:room-media-teardown'

export interface RoomMediaTeardownDetail {
  /** true = 停止并释放；false = 仅暂停，保留引擎与进度供重连恢复 */
  full: boolean
}

export function dispatchRoomMediaTeardown(full: boolean): void {
  window.dispatchEvent(
    new CustomEvent<RoomMediaTeardownDetail>(ROOM_MEDIA_TEARDOWN_EVENT, {
      detail: { full },
    })
  )
}
