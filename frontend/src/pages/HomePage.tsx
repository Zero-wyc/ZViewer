import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Share2,
  PlayCircle,
  Shield,
  LayoutDashboard,
  Wifi,
  WifiOff,
  Loader2,
  Settings,
  User,
  PanelRightOpen,
  Lock,
  Unlock,
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { LoadingLine } from '@/components/ui/LoadingLine'
import { Tag } from '@/components/ui/Tag'
import { Space } from '@/components/ui/Space'
import { Title, Paragraph, Text } from '@/components/ui/Typography'
import { useAuthStore } from '@/store/authStore'
import { useSystemSettingsStore } from '@/store/systemSettingsStore'
import { useSocket } from '@/hooks/useSocket'
import { useHideBodyScrollbar } from '@/hooks/useHideBodyScrollbar'
import { apiFetch } from '@/lib/api'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

/** 主页快捷房间面板的房间条目（/api/rooms 返回结构子集） */
interface QuickRoomItem {
  roomId: string
  name: string | null
  status: 'active' | 'closed'
  requireApproval: boolean
  maxViewers: number
  hasPassword: boolean
  viewerCount: number
  sharerOnline: boolean
  mode: 'screen-share' | 'watch-together' | 'listen-together'
}

const Fade = ({
  children,
  delay = 0,
  className,
}: {
  children: React.ReactNode
  delay?: number
  className?: string
}) => (
  <div
    className={cn('zen-stagger-fade-up', className)}
    style={{ '--stagger-delay': `${delay}ms` } as React.CSSProperties}
  >
    {children}
  </div>
)

function HomePage() {
  useHideBodyScrollbar()
  const navigate = useNavigate()
  const { user, autoLoginStatus } = useAuthStore()
  const { connected } = useSocket()
  const { roomCreationMode } = useSystemSettingsStore()

  const isRoot = user?.role === 'root'
  const isAdmin = user?.role === 'admin' || isRoot
  const isGuest = user?.role === 'guest'
  // 创建权限由 roomCreationMode 决定：guest 禁止，admin-only 仅管理员，all-users 所有用户
  const canCreateRoom =
    !isGuest && (isAdmin || roomCreationMode === 'all-users')

  // autoLogin 未完成或 socket 尚未连接时显示「连接中…」；断开后延迟 1.5s 再显示「连接断开」
  // 留出 websocket 升级与后端认证的握手时间
  const [allowDisconnected, setAllowDisconnected] = useState(false)
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (autoLoginStatus !== 'done') {
      setAllowDisconnected(false)
      return
    }
    const timer = setTimeout(() => setAllowDisconnected(true), 1500)
    return () => clearTimeout(timer)
  }, [autoLoginStatus])
  /* eslint-enable react-hooks/set-state-in-effect */

  const isConnecting =
    autoLoginStatus !== 'done' || (!connected && !allowDisconnected)

  // 展开状态持久化到 localStorage
  const [roomsPanelOpen, setRoomsPanelOpen] = useState(() => {
    try {
      return localStorage.getItem('home-rooms-panel-open') === '1'
    } catch {
      return false
    }
  })
  const [quickRooms, setQuickRooms] = useState<QuickRoomItem[]>([])
  const [roomsLoading, setRoomsLoading] = useState(false)

  const fetchQuickRooms = async () => {
    setRoomsLoading(true)
    try {
      const res = await apiFetch('/api/rooms')
      const data = (await res.json()) as {
        success: boolean
        rooms?: QuickRoomItem[]
      }
      if (data.success && data.rooms) {
        setQuickRooms(data.rooms.filter((r) => r.status === 'active'))
      }
    } catch (err) {
      console.error('[HomePage] fetch quick rooms error:', err)
    } finally {
      setRoomsLoading(false)
    }
  }

  // 展开状态下进入页面时拉取一次房间列表
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (roomsPanelOpen) void fetchQuickRooms()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅挂载时执行一次
  }, [])
  /* eslint-enable react-hooks/set-state-in-effect */

  const toggleRoomsPanel = () => {
    // 移动端无延伸空间，直接跳转房间列表页
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      navigate('/rooms')
      return
    }
    const next = !roomsPanelOpen
    setRoomsPanelOpen(next)
    try {
      localStorage.setItem('home-rooms-panel-open', next ? '1' : '0')
    } catch {
    }
    if (next) void fetchQuickRooms()
  }

  /** 面板条目点击进房，跳转参数与房间列表页一致 */
  const joinRoomDirectly = (room: QuickRoomItem) => {
    if (room.status !== 'active') return
    navigate(`/room/${room.roomId}`, {
      state: {
        fromList: true,
        hasPassword: room.hasPassword,
        name: room.name,
      },
    })
  }

  return (
    <div className="flex-1 flex items-center justify-center p-6">
      {/* 主内容与房间面板同卡，面板宽度 0↔300px 展开 */}
      <Card className="relative flex items-stretch overflow-hidden !p-0">
        {/* 主内容宽度固定，不随面板收展变化 */}
        <div className="relative w-[28rem] max-w-[calc(100vw-3rem)] p-4 text-center md:p-6">
          {/* 桌面端延伸面板，移动端直接跳转房间列表页 */}
          <button
            type="button"
            onClick={toggleRoomsPanel}
            className={cn(
              'absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-[var(--md-sys-shape-corner)] transition-all duration-200 hover:scale-105 active:scale-95',
              roomsPanelOpen
                ? 'text-[var(--md-sys-color-primary)]'
                : 'text-[var(--md-sys-color-outline)]'
            )}
            title={t('当前房间')}
            aria-label={t('查看当前房间列表')}
          >
            <PanelRightOpen className="h-5 w-5" />
          </button>
          <div className="mb-6">
            <Fade delay={80} className="inline-block">
              <img
                src="/favicon.jpg"
                alt="ZViewer"
                className="w-16 h-16 rounded-2xl mx-auto object-cover"
                style={{
                  boxShadow:
                    '0 12px 32px -8px color-mix(in srgb, var(--md-sys-color-primary) 35%, transparent)',
                }}
              />
            </Fade>
            <Fade delay={120}>
              <Title level={2} className="m-0">
                ZViewer
              </Title>
              <Paragraph type="secondary" className="m-0 mt-2">
                {t('多人同步追番、观影与远程共享平台')}
              </Paragraph>
            </Fade>
          </div>

          <Space direction="vertical" className="w-full px-1">
            {isGuest ? (
              <>
                <Fade delay={180}>
                  <Paragraph className="m-0 text-sm">
                    {t('当前以游客身份访问，可加入房间观看、发送评论与弹幕')}
                  </Paragraph>
                </Fade>
                <Fade delay={220} className="w-full">
                  <Button
                    size="lg"
                    icon={<LayoutDashboard className="h-5 w-5" />}
                    block
                    onClick={() => navigate('/rooms')}
                  >
                    {t('房间列表')}
                  </Button>
                </Fade>
                <Fade delay={260} className="w-full">
                  <Button
                    variant="primary"
                    size="lg"
                    icon={<PlayCircle className="h-5 w-5" />}
                    block
                    onClick={() => navigate('/join')}
                  >
                    {t('加入房间')}
                  </Button>
                </Fade>
                <Fade delay={300}>
                  <Paragraph type="secondary" className="text-xs m-0">
                    {t('登录后可保留历史与身份，注册后需管理员审核')}
                  </Paragraph>
                </Fade>
              </>
            ) : (
              <>
                <Fade delay={180} className="w-full">
                  <Button
                    variant="primary"
                    size="lg"
                    icon={<Share2 className="h-5 w-5" />}
                    block
                    disabled={!canCreateRoom}
                    onClick={() => canCreateRoom && navigate('/room')}
                  >
                    {t('开始共享')}
                  </Button>
                </Fade>
                {!canCreateRoom && (
                  <Fade delay={220}>
                    <Paragraph type="secondary" className="text-xs m-0">
                      {isGuest
                        ? t('登录后可创建房间')
                        : t('当前仅管理员可创建房间，请联系管理员开启权限')}
                    </Paragraph>
                  </Fade>
                )}
                <Fade delay={260} className="w-full">
                  <Button
                    size="lg"
                    icon={<LayoutDashboard className="h-5 w-5" />}
                    block
                    onClick={() => navigate('/rooms')}
                  >
                    {t('房间列表')}
                  </Button>
                </Fade>
                <Fade delay={300} className="w-full">
                  <Button
                    size="lg"
                    icon={<PlayCircle className="h-5 w-5" />}
                    block
                    onClick={() => navigate('/join')}
                  >
                    {t('加入房间')}
                  </Button>
                </Fade>

                {isAdmin && (
                  <Fade delay={360} className="w-full">
                    <Button
                      variant="secondary"
                      size="lg"
                      icon={<Shield className="h-5 w-5" />}
                      block
                      onClick={() => navigate('/admin')}
                    >
                      {t('管理页面')}
                    </Button>
                  </Fade>
                )}
              </>
            )}
          </Space>

          <Fade delay={400}>
            <div className="mt-6 flex flex-col items-center gap-2">
              {user ? (
                <Tag
                  className="px-3 py-1.5"
                  icon={
                    isRoot || isAdmin ? (
                      <Shield
                        className="w-3.5 h-3.5"
                        style={{ color: 'var(--md-sys-color-primary)' }}
                      />
                    ) : (
                      <User className="w-3.5 h-3.5" />
                    )
                  }
                >
                  {isRoot
                    ? t('超级管理员：{{username}}', { username: user.username })
                    : isAdmin
                      ? t('管理员：{{username}}', { username: user.username })
                      : t('当前用户：{{username}}', {
                          username: user.username,
                        })}
                </Tag>
              ) : (
                <Tag
                  className="px-3 py-1.5"
                  icon={<WifiOff className="w-3.5 h-3.5" />}
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  {t('正在校验登录状态…')}
                </Tag>
              )}
              {connected ? (
                <Tag
                  tinted
                  color="success"
                  icon={<Wifi className="w-3.5 h-3.5" />}
                  className="px-3 py-1.5"
                >
                  {t('已连接')}
                </Tag>
              ) : isConnecting ? (
                <Tag
                  tinted
                  color="primary"
                  icon={<Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  className="px-3 py-1.5"
                >
                  {t('连接中…')}
                </Tag>
              ) : (
                <Tag
                  tinted
                  color="danger"
                  icon={<WifiOff className="w-3.5 h-3.5" />}
                  className="px-3 py-1.5"
                >
                  {t('连接断开')}
                </Tag>
              )}
            </div>
          </Fade>

          <Fade delay={460}>
            <div className="mt-5 flex items-center justify-center gap-1 text-xs text-[var(--md-sys-color-on-surface-variant)]">
              <Settings className="h-3 w-3" />
              <span>{t('主题设置可在右上角菜单中调整')}</span>
            </div>
          </Fade>
        </div>

        
        <div
          className="relative hidden shrink-0 overflow-hidden transition-[width] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] md:block"
          style={{
            width: roomsPanelOpen ? 448 : 0,
            willChange: 'width',
          }}
        >
          <div
            className={cn(
              'absolute inset-y-0 left-0 flex w-[28rem] flex-col border-l border-[var(--md-sys-color-outline-variant)] transition-opacity duration-300',
              roomsPanelOpen ? 'opacity-100' : 'opacity-0'
            )}
            aria-hidden={!roomsPanelOpen}
          >
            <div className="flex flex-none items-center gap-2 border-b border-[var(--md-sys-color-outline-variant)] px-4 py-3">
              <LayoutDashboard className="h-4 w-4 text-[var(--md-sys-color-primary)]" />
              <span className="flex-1 text-sm font-semibold text-[var(--md-sys-color-on-surface)]">
                {t('当前房间')}
              </span>
              <span
                className="rounded-full px-2 py-0.5 text-[10px] font-medium tabular-nums"
                style={{
                  backgroundColor:
                    'color-mix(in srgb, var(--md-sys-color-primary) 12%, transparent)',
                  color: 'var(--md-sys-color-primary)',
                }}
              >
                {roomsLoading
                  ? '…'
                  : t('{{length}} 个进行中', { length: quickRooms.length })}
              </span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
              {roomsLoading ? (
                <LoadingLine />
              ) : quickRooms.length === 0 ? (
                <div className="flex h-20 items-center justify-center text-xs text-[var(--md-sys-color-on-surface-variant)]">
                  {t('暂无进行中的房间')}
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {quickRooms.map((room) => (
                    <div
                      key={room.roomId}
                      className="glass-card flex cursor-pointer flex-col gap-1.5 p-3 transition-opacity hover:opacity-90 sm:flex-row sm:items-center sm:justify-between"
                      onClick={() => joinRoomDirectly(room)}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-[var(--md-sys-color-on-surface)]">
                            {room.name || room.roomId}
                          </span>
                          <Tag color="success">{t('进行中')}</Tag>
                          {room.requireApproval ? (
                            <Tag color="warning">{t('需确认')}</Tag>
                          ) : (
                            <Tag color="cyan">{t('直接加入')}</Tag>
                          )}
                          {room.hasPassword ? (
                            <Tag color="purple">
                              <Lock className="mr-1 inline h-3 w-3" />
                              {t('有密码')}
                            </Tag>
                          ) : (
                            <Tag color="default">
                              <Unlock className="mr-1 inline h-3 w-3" />
                              {t('无密码')}
                            </Tag>
                          )}
                          <Tag color="default">
                            {room.mode === 'screen-share'
                              ? t('屏幕共享')
                              : room.mode === 'listen-together'
                                ? t('一起听')
                                : t('一起看')}
                          </Tag>
                        </div>
                        <Text type="secondary" className="text-xs">
                          {t(
                            '房间 ID: {{roomId}} · 观众 {{viewerCount}} /{{value}} {{maxViewers}} · 分享端 {{value2}}',
                            {
                              roomId: room.roomId,
                              viewerCount: room.viewerCount,
                              value: ' ',
                              maxViewers: room.maxViewers,
                              value2: room.sharerOnline ? t('在线') : t('离线'),
                            }
                          )}
                        </Text>
                      </div>
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<PlayCircle className="h-4 w-4" />}
                        onClick={(e) => {
                          e.stopPropagation()
                          joinRoomDirectly(room)
                        }}
                        disabled={room.status !== 'active'}
                      >
                        {t('加入房间')}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </Card>
    </div>
  )
}

export default HomePage
