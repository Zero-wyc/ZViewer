import { useCallback, useRef } from 'react'
import type { RefObject } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { useRoomStore } from '@/store/roomStore'
import { getBilibiliParseOptions } from '@/modules/bilibili/parseOptions'
import type { WatchTogetherState, ControlAction } from '../types'
import { SOCKET_EVENT } from '../constants'
import {
  buildStateFromVideo,
  isStateEqual,
  computeStateDiff,
} from '../services'

export interface UseHostBroadcastOptions {
  roomId: string
  isHostRef: RefObject<boolean>
  videoRef: RefObject<HTMLVideoElement | null>
}

export interface UseHostBroadcastReturn {
  broadcastState: (state: WatchTogetherState) => void
  sendControl: (action: ControlAction, value?: number) => void
  forceSync: () => void
}

/**
 * 房主广播：向观众广播完整状态与离散控制指令
 * broadcastState 用 isStateEqual 跳过等价状态，避免正常播放时每 500ms 广播；sendControl 提供亚 500ms 的即时响应
 * 只声明函数不绑副作用，事件监听在 useVideoEventBindings
 */
export function useHostBroadcast({
  roomId,
  isHostRef,
  videoRef,
}: UseHostBroadcastOptions): UseHostBroadcastReturn {
  const { socket } = useSocket()
  // 最近一次广播的状态：用于浅比较跳过等价广播
  const lastStateRef = useRef<WatchTogetherState | null>(null)
  // 广播序号，每次递增；观众检测跳号（socket 重连窗口丢包）即主动请求全量状态
  // 避免 diff 合并基线错位导致字段静默发散
  const seqRef = useRef(0)

  const broadcastState = useCallback(
    (state: WatchTogetherState) => {
      if (!socket || !isHostRef.current) return
      // 注入房主 CLI 标记，观众据此决定是否强制走 MP4（观众用不了房主的 CLI 代理）
      const movieId = useRoomStore.getState().currentMovieId
      const stateWithCli: WatchTogetherState = {
        ...state,
        hostCliEnabled:
          movieId != null
            ? getBilibiliParseOptions(movieId).cliEnabled
            : state.hostCliEnabled,
      }
      // 浅比较跳过等价状态：房主正常播放时 currentTime 增长 < 0.5s 不广播
      if (isStateEqual(lastStateRef.current, stateWithCli)) return
      // 增量 diff，观众合并到现有 state 减少全量替换
      const diff = computeStateDiff(lastStateRef.current, stateWithCli)
      lastStateRef.current = stateWithCli
      seqRef.current += 1
      socket.emit(SOCKET_EVENT.STATE, {
        roomId,
        state: stateWithCli,
        diff,
        seq: seqRef.current,
        // 发送时刻时间戳：服务端据此补偿传输延迟，使持久化基线锚定服务器时间轴
        clientTs: Date.now(),
      })
    },
    [socket, roomId, isHostRef]
  )

  const sendControl = useCallback(
    (action: ControlAction, value?: number) => {
      if (!socket || !isHostRef.current) return
      socket.emit(SOCKET_EVENT.CONTROL, {
        roomId,
        action,
        value,
        clientTs: Date.now(),
      })
    },
    [socket, roomId, isHostRef]
  )

  const forceSync = useCallback(() => {
    if (!socket || !isHostRef.current) return
    const video = videoRef.current
    const storeState = useRoomStore.getState().watchTogether
    const newState = buildStateFromVideo(video, storeState)
    // 注入房主 CLI 标记（与 broadcastState 一致）
    const movieId = useRoomStore.getState().currentMovieId
    if (movieId != null) {
      newState.hostCliEnabled = getBilibiliParseOptions(movieId).cliEnabled
    }
    // forceSync 总是广播，跳过浅比较；seq 递增以触发观众端无条件全量应用
    lastStateRef.current = newState
    seqRef.current += 1
    socket.emit(SOCKET_EVENT.STATE, {
      roomId,
      state: newState,
      seq: seqRef.current,
      clientTs: Date.now(),
    })
  }, [socket, roomId, isHostRef, videoRef])

  return {
    broadcastState,
    sendControl,
    forceSync,
  }
}
