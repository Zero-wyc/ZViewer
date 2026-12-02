/**
 * 房主房间模式切换：emit update-room-mode，处理 ack、超时与断线
 * 顶栏与音乐导航共用同一份状态与监听
 */
import { useEffect, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import { message } from '@/components/ui/message'
import { useRoomStore, type RoomMode } from '@/store/roomStore'
import { t } from '@/i18n'

export const MODE_LABELS: Record<RoomMode, string> = {
  'watch-together': '一起看',
  'screen-share': '投屏',
  'listen-together': '一起听',
}

/** 滑块选项顺序（一起看 → 投屏 → 一起听） */
export const MODE_ORDER: RoomMode[] = [
  'watch-together',
  'screen-share',
  'listen-together',
]

export function useRoomModeSwitch(
  socket: Socket | null,
  roomId: string,
  isHost: boolean
) {
  const roomMode = useRoomStore((state) => state.mode)
  const setMode = useRoomStore((state) => state.setMode)
  // 等待后端确认期间显示加载占位
  const [isModeSwitching, setIsModeSwitching] = useState(false)

  // 用请求 id 与超时定时器防止新旧切换竞态
  const switchingRef = useRef<{
    id: number
    timer: ReturnType<typeof setTimeout> | null
  } | null>(null)

  // 观众跟随房主切换，同时清除本地加载占位
  useEffect(() => {
    if (!socket) return

    const handleRoomModeChanged = (data: { mode: RoomMode }) => {
      setMode(data.mode)
      setIsModeSwitching(false)
    }

    const handleDisconnect = () => {
      if (switchingRef.current) {
        if (switchingRef.current.timer) {
          clearTimeout(switchingRef.current.timer)
        }
        switchingRef.current = null
        setIsModeSwitching(false)
        message.error(t('连接已断开，请刷新页面后重试'))
      }
    }

    socket.on('room-mode-changed', handleRoomModeChanged)
    socket.on('disconnect', handleDisconnect)

    return () => {
      if (switchingRef.current?.timer) {
        clearTimeout(switchingRef.current.timer)
      }
      switchingRef.current = null
      setIsModeSwitching(false)
      socket.off('room-mode-changed', handleRoomModeChanged)
      socket.off('disconnect', handleDisconnect)
    }
  }, [socket, setMode])

  const handleSwitchMode = (targetMode: RoomMode) => {
    if (!socket || !isHost || targetMode === roomMode || isModeSwitching) {
      return
    }

    const nextId = (switchingRef.current?.id ?? 0) + 1
    if (switchingRef.current?.timer) {
      clearTimeout(switchingRef.current.timer)
    }
    switchingRef.current = { id: nextId, timer: null }
    setIsModeSwitching(true)

    const timer = setTimeout(() => {
      if (switchingRef.current?.id === nextId) {
        switchingRef.current = null
        setIsModeSwitching(false)
        message.error(t('切换超时，请重试'))
      }
    }, 5000)

    switchingRef.current.timer = timer

    socket.emit(
      'update-room-mode',
      { roomId, mode: targetMode },
      (response: {
        success: boolean
        message?: string
        data?: { mode?: RoomMode }
      }) => {
        if (switchingRef.current?.id !== nextId) {
          return
        }
        if (switchingRef.current.timer) {
          clearTimeout(switchingRef.current.timer)
        }
        switchingRef.current = null

        // mode 在 ack 的 data 字段内
        const mode = response.data?.mode
        if (response.success && mode) {
          setMode(mode)
        } else {
          message.error(response.message ?? t('切换模式失败'))
        }
        setIsModeSwitching(false)
      }
    )
  }

  return { isModeSwitching, handleSwitchMode }
}
