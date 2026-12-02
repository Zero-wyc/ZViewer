/** 一起听主区域外壳：导航、内容页、底部播放条与完整播放器覆盖层；复用外层 MusicPlayerProvider */
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, X } from 'lucide-react'
import type { Socket } from 'socket.io-client'
import { Spinner } from '@/components/ui/Spinner'
import { cn } from '@/lib/utils'
import { useMusicStore } from '../store'
import { useMusicPlayer, MusicPlayerContext } from '../hooks/useMusicPlayer'
import { MusicPlayerProvider } from '../MusicPlayerContext'
import { ListenTogetherPanel } from './ListenTogetherPanel'
import { MusicTopNav, type RoomModeMenuState } from './MusicTopNav'
import { MusicWidgetBar } from './MusicWidgetBar'
import { MusicQueuePopup } from './MusicQueuePopup'
import { MusicSideDock } from './MusicSideDock'
import { MusicQrLoginModal } from './MusicQrLoginModal'
import { MusicHomePage } from '../pages/MusicHomePage'
import { MusicBilibiliPage } from '../pages/MusicBilibiliPage'
import { MusicSearchPage } from '../pages/MusicSearchPage'
import { MusicFmPage } from '../pages/MusicFmPage'
import { MusicMyPage } from '../pages/MusicMyPage'
import { MusicCloudPage } from '../pages/MusicCloudPage'
import { MusicSettingsPage } from '../pages/MusicSettingsPage'
import { useNcmLogin } from '../hooks/useNcmLogin'
import { useCliAgent } from '@/hooks/useCliAgent'
import { useMediaSessionSync } from '../hooks/useMediaSession'
import { t } from '@/i18n'

export interface MusicAppShellProps {
  socket: Socket | null
  roomId: string
  isHost: boolean
  username?: string
  canManage?: boolean
  roomModeMenu?: RoomModeMenuState
  isModeSwitching?: boolean
}

const SYNC_NOTICE_AUTO_DISMISS_MS = 5000
const SYNC_ACK_TTL_MS = 4000

export function MusicAppShell({
  socket,
  roomId,
  isHost,
  username,
  canManage = false,
  roomModeMenu,
  isModeSwitching = false,
}: MusicAppShellProps) {
  // 复用外层 Provider，独立使用时自建，避免双引擎
  const outerPlayer = useContext(MusicPlayerContext)
  if (outerPlayer) {
    return (
      <ShellInner
        socket={socket}
        roomId={roomId}
        isHost={isHost}
        username={username}
        canManage={canManage}
        roomModeMenu={roomModeMenu}
        isModeSwitching={isModeSwitching}
      />
    )
  }
  return (
    <MusicPlayerProvider
      socket={socket}
      roomId={roomId}
      isHost={isHost}
      username={username}
    >
      <ShellInner
        socket={socket}
        roomId={roomId}
        isHost={isHost}
        username={username}
        canManage={canManage}
        roomModeMenu={roomModeMenu}
        isModeSwitching={isModeSwitching}
      />
    </MusicPlayerProvider>
  )
}

function ShellInner({
  socket,
  roomId,
  isHost,
  username,
  canManage,
  roomModeMenu,
  isModeSwitching,
}: {
  socket: Socket | null
  roomId: string
  isHost: boolean
  username?: string
  canManage: boolean
  roomModeMenu?: RoomModeMenuState
  isModeSwitching: boolean
}) {
  const page = useMusicStore((s) => s.page)
  const playerOverlayOpen = useMusicStore((s) => s.playerOverlayOpen)
  const playerOverlayClosing = useMusicStore((s) => s.playerOverlayClosing)
  const queuePopupOpen = useMusicStore((s) => s.queuePopupOpen)
  const loginModalOpen = useMusicStore((s) => s.loginModalOpen)
  const setLoginModalOpen = useMusicStore((s) => s.setLoginModalOpen)
  const closePlayerOverlay = useMusicStore((s) => s.closePlayerOverlay)

  // 触屏无 hover，收起按钮默认隐藏、触摸后显形 3s；桌面沿用 hover
  const [overlayCloseVisible, setOverlayCloseVisible] = useState(false)
  const overlayCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  const flashOverlayClose = useCallback(() => {
    setOverlayCloseVisible(true)
    if (overlayCloseTimerRef.current) clearTimeout(overlayCloseTimerRef.current)
    overlayCloseTimerRef.current = setTimeout(
      () => setOverlayCloseVisible(false),
      3000
    )
  }, [])
  useEffect(() => {
    return () => {
      if (overlayCloseTimerRef.current)
        clearTimeout(overlayCloseTimerRef.current)
    }
  }, [])

  // 登录态为内存态，壳层挂载即恢复，否则扫码弹窗未打开时账户菜单显示未登录
  useNcmLogin()

  // CLI 代理常驻订阅：立即拉取并每 3s 轮询；CLI 在服务器全局注册
  useCliAgent()

  // Media Session 常驻挂载：锁屏与通知栏播放控制
  useMediaSessionSync()

  const {
    approveControl,
    rejectControl,
    canControl,
    hostOffline,
    syncNotice,
    syncNoticeKind,
    setSyncNotice,
  } = useMusicPlayer()

  useEffect(() => {
    if (!syncNotice) return
    const timer = setTimeout(
      () => setSyncNotice(null),
      SYNC_NOTICE_AUTO_DISMISS_MS
    )
    return () => clearTimeout(timer)
  }, [syncNotice, setSyncNotice])

  // 清除后保留文案 0.3s 播退出动画；状态同步在 render 期，定时器卸载在 effect
  const [noticeView, setNoticeView] = useState<{
    text: string
    kind: 'info' | 'approval'
  } | null>(null)
  const [noticeLeaving, setNoticeLeaving] = useState(false)
  if (syncNotice) {
    if (
      noticeLeaving ||
      noticeView?.text !== syncNotice ||
      noticeView?.kind !== syncNoticeKind
    ) {
      setNoticeView({ text: syncNotice, kind: syncNoticeKind })
      setNoticeLeaving(false)
    }
  } else if (noticeView && !noticeLeaving) {
    setNoticeLeaving(true)
  }
  useEffect(() => {
    if (!noticeLeaving) return
    const timer = setTimeout(() => {
      setNoticeLeaving(false)
      setNoticeView(null)
    }, 300)
    return () => clearTimeout(timer)
  }, [noticeLeaving])

  const syncAcks = useMusicStore((s) => s.syncAcks)
  useEffect(() => {
    if (syncAcks.length === 0) return
    const timer = setTimeout(() => {
      useMusicStore.getState().pruneSyncAcks(SYNC_ACK_TTL_MS)
    }, SYNC_ACK_TTL_MS)
    return () => clearTimeout(timer)
  }, [syncAcks])

  // 过期回执转入 leaving 列表，播 0.3s 上飘淡出后卸载
  const [leavingAcks, setLeavingAcks] = useState<
    Array<{ id: number; username: string }>
  >([])
  const prevAcksRef = useRef<Array<{ id: number; username: string }>>([])
  useEffect(() => {
    const prev = prevAcksRef.current
    prevAcksRef.current = syncAcks
    const present = new Set(syncAcks.map((a) => a.id))
    const gone = prev.filter((a) => !present.has(a.id))
    if (gone.length === 0) return
    setLeavingAcks((l) => [...l, ...gone])
    const goneIds = new Set(gone.map((a) => a.id))
    setTimeout(() => {
      setLeavingAcks((l) => l.filter((a) => !goneIds.has(a.id)))
    }, 300)
  }, [syncAcks])

  // 离开音乐页只重置播放状态；引擎资源由 useListenTogether 卸载时释放
  useEffect(() => {
    return () => {
      useMusicStore.getState().resetPlayback()
    }
  }, [])

  const pageProps = { socket, roomId, canManage }

  return (
    // 100dvh 避免移动地址栏收展时遮挡底部播放条，不支持时回退 h-screen
    <div
      className="relative flex h-screen min-w-0 flex-col overflow-hidden"
      style={
        {
          height: '100dvh',
          // 音乐页文字用壁纸作用域变量，玻璃层另有自己的作用域
          '--md-sys-color-on-surface': 'var(--lt-raw-on-surface)',
          '--md-sys-color-on-surface-variant':
            'var(--lt-raw-on-surface-variant)',
          '--md-sys-color-outline': 'var(--lt-raw-outline)',
          '--md-sys-color-outline-variant': 'var(--lt-raw-outline-variant)',
        } as React.CSSProperties
      }
    >
      
      {(syncAcks.length > 0 || leavingAcks.length > 0) &&
        (() => {
          const leavingIds = new Set(leavingAcks.map((a) => a.id))
          const shown = [
            ...syncAcks.filter((a) => !leavingIds.has(a.id)),
            ...leavingAcks,
          ]
          return (
            <div className="pointer-events-none absolute bottom-2 left-3 z-[60] flex flex-col items-start gap-1.5">
              {shown.map((ack) => (
                <div
                  key={ack.id}
                  className={cn(
                    'zen-notice-bar flex items-center gap-1.5 rounded-[12px] px-3 py-1.5 text-[11px] font-medium',
                    leavingIds.has(ack.id)
                      ? 'zen-notice-leave'
                      : 'zen-notice-drop-in'
                  )}
                >
                  <Check
                    className="h-3 w-3 shrink-0"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                    strokeWidth={2.5}
                  />
                  {ack.username} {t('已同步')}
                </div>
              ))}
            </div>
          )
        })()}

      
      <div className="pointer-events-none absolute left-4 top-4 z-[60] flex max-w-[calc(100%-2rem)] flex-col items-start gap-2 max-md:left-3 max-md:top-3">
        {hostOffline && !canControl && (
          <div className="zen-notice-bar zen-stagger-fade-up pointer-events-auto flex items-center gap-2 rounded-[14px] px-3.5 py-2 text-xs font-medium">
            <span className="relative flex h-1.5 w-1.5 shrink-0">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--md-sys-color-tertiary)] opacity-60" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-[var(--md-sys-color-tertiary)]" />
            </span>
            {t('房主已离开，您可以自主控制播放')}
          </div>
        )}
        {(syncNotice || noticeLeaving) && noticeView && (
          <div
            className={cn(
              'zen-notice-bar pointer-events-auto flex items-center gap-2.5 rounded-[14px] py-2 pl-3.5 pr-2 text-xs font-medium',
              noticeLeaving ? 'zen-notice-leave' : 'zen-notice-drop-in'
            )}
          >
            <span>{noticeView.text}</span>
            {/* 仅审批类提示渲染通过/拒绝按钮 */}
            {isHost && !noticeLeaving && noticeView.kind === 'approval' && (
              <span className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={approveControl}
                  className="flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-bold text-[#111114] transition-all hover:opacity-85 active:scale-95"
                  style={{ backgroundColor: 'rgba(255, 255, 255, 0.92)' }}
                  title={t('通过申请')}
                >
                  <Check className="h-3 w-3" strokeWidth={2.5} />
                  {t('通过')}
                </button>
                <button
                  type="button"
                  onClick={rejectControl}
                  className="flex h-6 items-center gap-1 rounded-full border border-white/20 px-2.5 text-[11px] font-medium text-[#ff6b6b] transition-colors hover:border-white/35 hover:bg-white/10 active:scale-95"
                  title={t('拒绝申请')}
                >
                  <X className="h-3 w-3" />
                  {t('拒绝')}
                </button>
              </span>
            )}
          </div>
        )}
      </div>

      
      <MusicTopNav isHost={isHost} roomModeMenu={roomModeMenu} />

      
      <main className="zen-scroll min-h-0 flex-1 overflow-y-auto pb-[118px] max-md:pb-[calc(96px+env(safe-area-inset-bottom))]">
        {page === 'home' && <MusicHomePage {...pageProps} />}
        {page === 'search' && <MusicSearchPage {...pageProps} />}
        {page === 'fm' && <MusicFmPage roomId={roomId} isHost={isHost} />}
        {page === 'mymusic' && <MusicMyPage {...pageProps} />}
        {page === 'cloud' && <MusicCloudPage {...pageProps} />}
        {page === 'bilibili' && (
          <MusicBilibiliPage
            socket={socket}
            roomId={roomId}
            isHost={isHost}
            canManage={canManage}
          />
        )}
        {page === 'settings' && <MusicSettingsPage />}
      </main>

      
      <div
        className={cn(
          'fixed left-1/2 z-30 w-[722px] max-w-[calc(100%-2rem)] -translate-x-1/2 transition-[bottom] duration-500 ease-[cubic-bezier(0.14,0.91,0.58,1)]',
          // 手机端贴边并预留 iOS 安全区
          playerOverlayOpen
            ? 'bottom-[-70px]'
            : 'bottom-[35px] max-md:bottom-[calc(10px+env(safe-area-inset-bottom))]'
        )}
      >
        <MusicWidgetBar />
        {queuePopupOpen && !playerOverlayOpen && !playerOverlayClosing && (
          <MusicQueuePopup
            socket={socket}
            roomId={roomId}
            isHost={isHost}
            canManage={canManage}
          />
        )}
      </div>

      
      {!playerOverlayOpen && !playerOverlayClosing && (
        <MusicSideDock
          socket={socket}
          roomId={roomId}
          username={username}
          isHost={isHost}
          canManage={canManage}
        />
      )}

      
      {playerOverlayOpen && (
        <div
          onPointerDown={flashOverlayClose}
          className={
            playerOverlayClosing
              ? 'player-slide-out absolute inset-0 z-40'
              : 'player-slide-in absolute inset-0 z-40'
          }
        >
          <ListenTogetherPanel
            socket={socket}
            roomId={roomId}
            isHost={isHost}
            username={username}
            canManage={canManage}
          />
          
          <div className="group/hide absolute right-3 top-3 z-[70] h-16 w-16 max-md:right-2 max-md:top-2">
            <button
              type="button"
              className={cn(
                'flex h-9 w-9 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-[opacity,transform] duration-200 active:scale-90',
                overlayCloseVisible
                  ? 'pointer-events-auto opacity-100'
                  : 'pointer-events-none opacity-0 group-hover/hide:pointer-events-auto group-hover/hide:opacity-100'
              )}
              onClick={closePlayerOverlay}
              title={t('收起播放器')}
              aria-label={t('收起播放器')}
            >
              <ChevronDown className="h-5 w-5" />
            </button>
          </div>
        </div>
      )}

      
      {loginModalOpen && (
        <MusicQrLoginModal onClose={() => setLoginModalOpen(false)} />
      )}

      
      {isModeSwitching && (
        <div
          className="absolute inset-0 z-[90] flex items-center justify-center"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-surface) 80%, transparent)',
          }}
        >
          <Spinner tip={t('正在切换模式...')} size={32} />
        </div>
      )}
    </div>
  )
}
