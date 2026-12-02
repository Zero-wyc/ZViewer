import { type ReactNode } from 'react'
import { Card } from '@/components/ui/Card'
import { cn } from '@/lib/utils'

interface CinemaLayoutProps {
  children: ReactNode
  /** 房间信息面板（watch-together 模式使用） */
  roomInfoPanel?: ReactNode
  /** 影片列表面板（watch-together 模式使用） */
  movieListPanel?: ReactNode
  /** 添加影片面板（watch-together 模式使用） */
  moviePushPanel?: ReactNode
  /** 投屏状态面板：提供时替代三列网格，底部只渲染此面板 */
  statsPanel?: ReactNode
  chatPanel: ReactNode
  /** CSS 模拟网页全屏：fixed 铺满视口并隐藏底部与聊天区 */
  webFullscreen?: boolean
}

export function CinemaLayout({
  children,
  roomInfoPanel,
  movieListPanel,
  moviePushPanel,
  statsPanel,
  chatPanel,
  webFullscreen = false,
}: CinemaLayoutProps) {
  const cardContainerClass = 'glass-card rounded-2xl p-4'

  // screen-share 模式渲染状态面板，其余模式渲染三列网格
  const bottomContent = statsPanel ? (
    <div className="flex flex-col gap-4">
      {roomInfoPanel && (
        <div className={cardContainerClass}>{roomInfoPanel}</div>
      )}
      <div className={cardContainerClass}>{statsPanel}</div>
    </div>
  ) : (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <div className={cardContainerClass}>{roomInfoPanel}</div>
      <div className={cardContainerClass}>{movieListPanel}</div>
      <div className={cardContainerClass}>{moviePushPanel}</div>
    </div>
  )

  return (
    <div
      className={cn(
        'p-4 lg:p-6',
        webFullscreen
          ? 'fixed inset-0 z-[100] h-screen overflow-hidden p-0'
          : 'min-h-[calc(100vh-64px)]'
      )}
      style={{ backgroundColor: 'transparent' }}
    >
      <Card
        disableAnimation={webFullscreen}
        className={cn(
          'relative mx-auto flex w-full flex-col overflow-hidden bg-transparent',
          webFullscreen
            ? 'h-full w-full max-w-none !rounded-none !border-0 !bg-black !p-0 !shadow-none !backdrop-filter-none'
            : 'max-w-[1600px]'
        )}
      >
        <div
          className={cn(
            'gap-4 p-4 lg:flex-row',
            webFullscreen ? 'flex h-full flex-col p-0' : 'flex flex-col'
          )}
        >
          {/* 主区域 */}
          <div className="flex min-w-0 flex-1 flex-col gap-4">
            {/* 播放器区域 */}
            <div
              className={cn(
                'relative w-full overflow-hidden rounded-2xl',
                !webFullscreen && 'rounded-2xl'
              )}
              style={
                webFullscreen
                  ? { height: '100%', backgroundColor: '#000' }
                  : {
                      aspectRatio: '16 / 9',
                      backgroundColor: '#000',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                    }
              }
            >
              {children}
            </div>

            {/* 底部信息与控制区，网页全屏时隐藏 */}
            {!webFullscreen && bottomContent}
          </div>

          {/* 右侧聊天区，网页全屏时隐藏 */}
          {!webFullscreen && (
            <div className="glass-card w-full flex-shrink-0 rounded-2xl lg:w-[340px]">
              <div className="p-4">{chatPanel}</div>
            </div>
          )}
        </div>
      </Card>
    </div>
  )
}
