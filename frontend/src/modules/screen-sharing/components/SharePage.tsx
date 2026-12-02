/** 房主端投屏分发器：按 shareMethod 分发到 WebRTC 或 OBS 推流，共用加入审批通知 */
import { useCallback, useEffect, useState } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { useRoomStore } from '@/store/roomStore'
import { SegmentedToggle } from '@/components/ui/SegmentedToggle'
import { message } from '@/components/ui/message'
import { RequestNotification } from '@/components/ui/RequestNotification'
import type { RequestNotificationItem } from '@/components/ui/RequestNotification'
import { useShareMethod } from '../hooks/useShareMethod'
import WebrtcSharePage from './WebrtcSharePage'
import type { ShareEdgeStats } from '../core/edge-stats'
import { StreamPushPage } from './StreamPushPage'
import { t } from '@/i18n'

interface SharePageProps {
  className?: string
  style?: React.CSSProperties
  onStatsEdgesChange?: (edges: ShareEdgeStats[]) => void
  /** 采集实测帧率变化回调，透传到 RoomPage 供 SharingStatusPanel 显示 */
  onCaptureFpsChange?: (fps: number | null) => void
  /** 媒体走向变化回调（直连 / 服务端转发）。 */
  onSharingModeChange?: (mode: 'direct' | 'relay') => void
}

function SharePage({
  className,
  style,
  onStatsEdgesChange,
  onCaptureFpsChange,
  onSharingModeChange,
}: SharePageProps) {
  const { socket } = useSocket()
  const setIsSharing = useRoomStore((state) => state.setIsSharing)
  const roomId = useRoomStore((state) => state.roomId)
  const currentRoomId = roomId ?? ''

  const { shareMethod, updateShareMethod } = useShareMethod(
    socket,
    currentRoomId,
    true
  )

  const handleShareMethodChange = useCallback(
    (value: string) => {
      if (value === shareMethod) return
      const previous = shareMethod
      // 后端切模式时会断开推流端，这里只负责切回 WebRTC 后的提示
      void updateShareMethod(value as 'webrtc' | 'stream-push').then((res) => {
        if (!res.success) {
          message.error(res.message ?? t('切换子模式失败'))
          return
        }
        if (previous === 'stream-push' && value === 'webrtc') {
          message.success(t('已切换为 WebRTC 共享，OBS 推流已断开'))
        }
      })
    },
    [shareMethod, updateShareMethod]
  )

  const [confirmJoin, setConfirmJoin] = useState<{
    viewerSocketId: string
  } | null>(null)

  useEffect(() => {
    if (!socket) return
    const handleJoinRequest = (data: { viewerSocketId: string }) => {
      setConfirmJoin({ viewerSocketId: data.viewerSocketId })
    }
    socket.on('join-request', handleJoinRequest)
    return () => void socket.off('join-request', handleJoinRequest)
  }, [socket])

  const handleApproveJoin = useCallback(() => {
    if (!confirmJoin || !socket) return
    const viewerSocketId = confirmJoin.viewerSocketId
    socket.emit(
      'approve-join',
      { viewerSocketId },
      (response: { success: boolean; message?: string }) => {
        if (response.success) message.success(t('已允许加入'))
        else message.error(response.message ?? t('允许加入失败'))
      }
    )
    setConfirmJoin(null)
  }, [confirmJoin, socket])

  const handleRejectJoin = useCallback(() => {
    if (!confirmJoin || !socket) return
    const viewerSocketId = confirmJoin.viewerSocketId
    socket.emit(
      'reject-join',
      { viewerSocketId },
      (response: { success: boolean; message?: string }) => {
        if (response.success) message.info(t('已拒绝加入'))
        else message.error(response.message ?? t('拒绝失败'))
      }
    )
    setConfirmJoin(null)
  }, [confirmJoin, socket])

  const joinRequestNotifications: RequestNotificationItem[] = []
  if (confirmJoin) {
    joinRequestNotifications.push({
      id: 'join',
      title: t('观看请求'),
      okText: t('允许'),
      cancelText: t('拒绝'),
      onOk: handleApproveJoin,
      onCancel: handleRejectJoin,
      autoCloseMs: 12000,
      content: (
        <>
          {t('有观看者请求加入房间（')}
          <span style={{ color: 'var(--md-sys-color-primary)' }}>
            {confirmJoin.viewerSocketId.slice(0, 8)}
          </span>
          {t('），是否允许？')}
        </>
      ),
    })
  }

  const handleCloseJoinNotification = useCallback((id: string) => {
    if (id === 'join') setConfirmJoin(null)
  }, [])

  // 切到 stream-push 时清除 WebRTC 共享状态
  useEffect(() => {
    if (shareMethod === 'stream-push') {
      setIsSharing(false)
    }
  }, [shareMethod, setIsSharing])

  return (
    <div className="relative h-full w-full">
      
      <div className="absolute left-1/2 top-3 z-20 -translate-x-1/2">
        <SegmentedToggle
          options={[
            { value: 'webrtc', label: t('WebRTC 共享') },
            { value: 'stream-push', label: t('OBS 推流') },
          ]}
          value={shareMethod}
          onChange={handleShareMethodChange}
        />
      </div>

      {shareMethod === 'stream-push' ? (
        <div className="h-full w-full pt-16">
          <StreamPushPage roomId={currentRoomId} />
        </div>
      ) : (
        <WebrtcSharePage
          className={className}
          style={style}
          onStatsEdgesChange={onStatsEdgesChange}
          onCaptureFpsChange={onCaptureFpsChange}
          onSharingModeChange={onSharingModeChange}
        />
      )}

      <RequestNotification
        items={joinRequestNotifications}
        onClose={handleCloseJoinNotification}
      />
    </div>
  )
}

export default SharePage
