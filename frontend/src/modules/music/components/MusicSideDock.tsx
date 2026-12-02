/** 右侧悬浮工具坞：语音聊天、评论、房间状态与流量统计常挂载，保持监听不中断 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import { VoiceChatPanel } from '@/modules/voice-chat/components/VoiceChatPanel'
import { TrafficPanel } from '@/modules/room/components/TrafficPanel'
import { RoomInfoPanel } from '@/modules/room/components/RoomInfoPanel'
import { CommentPanel } from '@/components/CommentPanel'
import { cn } from '@/lib/utils'
import { useSystemSettingsStore } from '@/store/systemSettingsStore'
import { t } from '@/i18n'

interface MusicSideDockProps {
  socket: Socket | null
  roomId: string
  username?: string
  isHost: boolean
  canManage: boolean
}

/** 鼠标移出后的收起延迟 ms，覆盖把手到面板之间的移动 */
const DOCK_CLOSE_DELAY_MS = 320

export function MusicSideDock({
  socket,
  roomId,
  username,
  isHost,
  canManage,
}: MusicSideDockProps) {
  // 面板卸载会断开语音连接，入口隐藏时有意如此
  const showVoiceChat = useSystemSettingsStore((s) => s.showVoiceChatButton)
  const showTraffic = useSystemSettingsStore((s) => s.showTrafficPanel)
  const [open, setOpen] = useState(false)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const handleEnter = useCallback(() => {
    clearCloseTimer()
    setOpen(true)
  }, [clearCloseTimer])

  const handleLeave = useCallback(() => {
    clearCloseTimer()
    closeTimerRef.current = setTimeout(
      () => setOpen(false),
      DOCK_CLOSE_DELAY_MS
    )
  }, [clearCloseTimer])

  
  useEffect(() => clearCloseTimer, [clearCloseTimer])

  return (
    <>
      {/* 右缘竖线把手：默认态的唯一可见元素；hover 滑出侧边栏，点击切换（触屏兜底） */}
      <div
        role="button"
        tabIndex={0}
        aria-label={open ? t('收起侧边工具栏') : t('展开侧边工具栏')}
        title={open ? t('收起侧边工具栏') : t('展开侧边工具栏')}
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
        onClick={() => {
          clearCloseTimer()
          setOpen((v) => !v)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            clearCloseTimer()
            setOpen((v) => !v)
          }
        }}
        className="fixed right-0 top-1/2 z-[45] h-28 w-[5px] -translate-y-1/2 cursor-pointer rounded-l-md transition-colors duration-200 max-md:h-44 max-md:w-[14px]"
        style={{
          backgroundColor: open
            ? 'var(--md-sys-color-primary)'
            : 'color-mix(in srgb, var(--md-sys-color-on-surface) 30%, transparent)',
        }}
      />

      {/* 悬浮侧边栏：三面板纵向堆叠同时可见（各自高度上限 + 容器滚动兜底）。
          毛玻璃：半透明底 + backdrop 高斯模糊（移动端经 lt-blur-surface 降档 8px） */}
      <aside
        aria-hidden={!open}
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
        className={cn(
          'lt-blur-surface fixed right-1.5 top-1/2 flex w-[344px] max-w-[calc(100vw-1.5rem)] -translate-y-1/2 flex-col overflow-hidden',
          'rounded-[var(--md-sys-shape-corner)] transition-all duration-300',
          // 滑出后必须压过 Live2D 宿主层（fixed inset-0，z-60）：一起听时
          // 左下角是角色设置/动捕预览的入口列，344px 宽的面板在窄屏上会
          // 伸到那一列上，层级低了按钮就会"浮"在面板上面（面板被挡）。
          // 收起时留 45，只是右侧一条把手，不必参与层级竞争
          open
            ? 'pointer-events-auto z-[70] translate-x-0 opacity-100'
            : 'pointer-events-none z-[45] translate-x-6 opacity-0'
        )}
        style={{
          maxHeight: 'min(760px, calc(100vh - 100px))',
          backgroundColor:
            'color-mix(in srgb, var(--md-sys-color-surface-container) 55%, transparent)',
          backdropFilter: 'blur(16px)',
          WebkitBackdropFilter: 'blur(16px)',
          border:
            '1px solid color-mix(in srgb, var(--md-sys-color-outline-variant) 60%, transparent)',
          boxShadow: '0 8px 32px rgba(0, 0, 0, 0.25)',
        }}
      >
        {/* 内容区：三面板纵向堆叠、常挂载（保持语音连接/房间监听）。
            side-dock-body：内嵌 glass-card 面板去白底只留分隔描边（见 index.css） */}
        <div className="side-dock-body zen-scroll flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
          {/* 语音聊天（成员较多时面板内部滚动，高度上限保护后面面板可见性） */}
          {showVoiceChat && (
            <div className="flex min-h-0 shrink-0 flex-col">
              <VoiceChatPanel
                embedded
                socket={socket}
                roomId={roomId}
                username={username}
                canManageVoice={canManage}
              />
            </div>
          )}
          {/* 评论区（房间成员实时讨论；一起听无视频画面，隐藏弹幕开关）。
              评论监听常挂载：收起侧栏不中断 new-comment 监听 */}
          <div className="flex h-[min(42vh,360px)] min-h-0 shrink-0 flex-col">
            <CommentPanel
              socket={socket}
              roomId={roomId}
              commentsOnly
              allowDanmaku={false}
            />
          </div>
          {/* 房间状态（成员/设置较多，内部滚动） */}
          <div className="max-h-[min(56vh,460px)] shrink-0 overflow-y-auto">
            <RoomInfoPanel roomId={roomId} isHost={isHost} />
          </div>
          {/* 流量统计（内容较少，自适应高度） */}
          {showTraffic && (
            <div className="shrink-0">
              <TrafficPanel embedded />
            </div>
          )}
        </div>
      </aside>
    </>
  )
}
