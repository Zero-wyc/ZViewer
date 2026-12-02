import { useEffect } from 'react'
import type { Socket } from 'socket.io-client'
import { useRoomStore, type ShareMethod } from '@/store/roomStore'
import { t } from '@/i18n'

export type { ShareMethod }

/**
 * 子模式管理：订阅 share-method-changed 同步到 store，updateShareMethod 仅房主可调，
 * 切换失败时返回错误信息
 *
 * @param isHost 是否房主
 */
export function useShareMethod(
  socket: Socket | null,
  roomId: string,
  isHost: boolean
) {
  const shareMethod = useRoomStore((state) => state.shareMethod)
  const setShareMethod = useRoomStore((state) => state.setShareMethod)
  const setStreamKey = useRoomStore((state) => state.setStreamKey)

  useEffect(() => {
    if (!socket || !roomId) return
    const handleShareMethodChanged = (payload: {
      roomId: string
      shareMethod: ShareMethod
      streamKey?: string | null
    }) => {
      if (payload.roomId !== roomId) return
      setShareMethod(payload.shareMethod)
      // 同步推流密钥，供 stream-push 子模式使用
      if (payload.streamKey !== undefined) {
        setStreamKey(payload.streamKey)
      }
    }
    socket.on('share-method-changed', handleShareMethodChanged)
    return () => {
      socket.off('share-method-changed', handleShareMethodChanged)
    }
  }, [socket, roomId, setShareMethod, setStreamKey])

  const updateShareMethod = async (
    method: ShareMethod
  ): Promise<{ success: boolean; message?: string }> => {
    if (!socket || !roomId) {
      return { success: false, message: t('Socket 未连接') }
    }
    if (!isHost) {
      return { success: false, message: t('仅房主可切换子模式') }
    }
    return new Promise((resolve) => {
      socket.emit(
        'update-share-method',
        { roomId, shareMethod: method },
        (response: {
          success: boolean
          message?: string
          data?: { shareMethod?: ShareMethod; streamKey?: string | null }
        }) => {
          if (response.success) {
            setShareMethod(method)
            // 同步推流密钥，供 stream-push 子模式使用
            if (response.data?.streamKey !== undefined) {
              setStreamKey(response.data.streamKey)
            }
          }
          resolve(response)
        }
      )
    })
  }

  return {
    shareMethod,
    updateShareMethod,
  }
}
