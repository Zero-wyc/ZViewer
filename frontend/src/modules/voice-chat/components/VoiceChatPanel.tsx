import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Users,
  Headphones,
  ChevronDown,
  RefreshCw,
  Settings,
  Volume2,
  VolumeX,
  UserX,
  X,
} from 'lucide-react'
import type { Socket } from 'socket.io-client'
import { useVoiceChat, type VoiceMember } from '../hooks/useVoiceChat'
import { useVoiceStatus } from '../hooks/useVoiceStatus'
import { useVoiceMicDevices } from '../hooks/useVoiceMicDevices'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/Button'
import { SectionHeader } from '@/components/ui/SectionHeader'
import { Slider } from '@/components/ui/Slider'
import { Switch } from '@/components/ui/Switch'
import { message } from '@/components/ui/message'
import { t } from '@/i18n'

interface VoiceChatPanelProps {
  socket: Socket | null
  roomId: string | undefined
  username?: string
  /** 已废弃 */
  isHost?: boolean
  /** 语音管理权限（房主或房管）：显示禁言、踢出按钮 */
  canManageVoice?: boolean
  /** 嵌入模式（一起听工具坞）：不 portal、不渲染触发按钮，直接填满父容器 */
  embedded?: boolean
}

export function VoiceChatPanel({
  roomId,
  username,
  canManageVoice = false,
  embedded = false,
}: VoiceChatPanelProps) {
  const [expanded, setExpanded] = useState(false)
  const [editingPeer, setEditingPeer] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsPopoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!settingsOpen) return undefined
    const onPointerDown = (event: Event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (settingsPopoverRef.current?.contains(target)) return
      if (target.closest('[data-voice-settings-trigger]')) return
      setSettingsOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () =>
      document.removeEventListener('pointerdown', onPointerDown, true)
  }, [settingsOpen])

  const {
    joined,
    joining,
    micEnabled,
    mediaConnected,
    selfId,
    members,
    transport,
    globalVolume,
    peerVolumes,
    micVolume,
    monitorEnabled,
    audioLevels,
    voiceMutedIds,
    join,
    leave,
    toggleMic,
    toggleMonitor,
    setGlobalVolume,
    setPeerVolume,
    setMicVolume,
    muteVoiceMember,
    kickVoiceMember,
  } = useVoiceChat({ roomId, username })

  // 浏览器麦克风设备列表与选择（supported=false 时不显示设备选择器）
  const micDevices = useVoiceMicDevices()

  // 媒体面未起时对端不发 offer，加入会一直转圈，入口先拦住
  const { available } = useVoiceStatus()
  const unavailable = available === false

  if (!roomId) return null

  const memberCount = members.length
  const isMe = (id: string) => id === selfId
  /** 成员显示名：LiveKit name 缺失时以 id 尾号消歧义 */
  const displayName = (member: VoiceMember, me: boolean) => {
    if (me) return t('我')
    const name = member.username?.trim()
    if (name && name !== '游客' && name !== 'guest') return name
    return t('游客 {{value}}', { value: member.id.slice(-4).toUpperCase() })
  }

  /** 展开态面板：悬浮与嵌入模式共用，嵌入时高度自适应并在面板内部滚动 */
  const panel = (
    <div
      className={cn(
        'glass-card relative flex flex-col overflow-hidden p-3',
        embedded
          ? 'w-full max-h-[min(50vh,420px)]'
          : 'zen-modal-content-enter w-64'
      )}
      style={
        embedded ? undefined : { maxHeight: 'min(420px, calc(100vh - 160px))' }
      }
    >
      {/* 标题栏 */}
      <SectionHeader
        icon={<Headphones className="h-4 w-4" />}
        title={t('语音聊天')}
        className="mb-2"
        subtitle={
          <div className="flex items-center gap-1.5">
            {/* 媒体未连通时显示连接状态；connect 成功不等于 ICE 连通
                独处房间没有 ICE 边，mediaConnected 直接为 true */}
            <span className="text-[10px] uppercase tracking-wide text-[var(--md-sys-color-on-surface-variant)]">
              {!joined
                ? t('未连接')
                : memberCount === 0
                  ? t('连接中…')
                  : mediaConnected
                    ? t('{{memberCount}} 人在线', { memberCount })
                    : t('媒体连接中…')}
            </span>
            {/* ICE 实测线路（UDP 直连 / TCP 兜底），媒体未连通时无有效线路 */}
            {joined && mediaConnected && transport && (
              <span
                className="rounded-full px-1.5 py-px text-[9px] font-semibold tracking-wide"
                style={{
                  backgroundColor:
                    transport === 'udp'
                      ? 'var(--md-sys-color-primary-container)'
                      : 'var(--md-sys-color-tertiary-container)',
                  color:
                    transport === 'udp'
                      ? 'var(--md-sys-color-on-primary-container)'
                      : 'var(--md-sys-color-on-tertiary-container)',
                }}
                title={
                  transport === 'udp'
                    ? t('语音媒体传输：UDP 直连（低延迟）')
                    : t('语音媒体传输：TCP 直连（UDP 被拦截时的兜底线路）')
                }
              >
                {transport.toUpperCase()}
              </span>
            )}
          </div>
        }
        extra={
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              data-voice-settings-trigger
              onClick={() => setSettingsOpen((open) => !open)}
              aria-label={t('语音设置')}
              aria-expanded={settingsOpen}
              title={t('语音设置')}
              className={cn(
                'rounded-full p-1 transition-colors',
                settingsOpen
                  ? 'bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]'
                  : 'text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-highest)]'
              )}
            >
              <Settings className="h-4 w-4" />
            </button>
            {!embedded && (
              <button
                type="button"
                onClick={() => {
                  setSettingsOpen(false)
                  setExpanded(false)
                }}
                className="rounded-full p-1 text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]"
              >
                <ChevronDown className="h-4 w-4" />
              </button>
            )}
          </div>
        }
      />

      {settingsOpen && (
        <div
          ref={settingsPopoverRef}
          className="absolute right-2 top-11 z-30 w-[224px] rounded-[var(--md-sys-radius-medium)] border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-high)] p-2.5 shadow-xl"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--md-sys-color-on-surface)]">
              {t('语音设置')}
            </span>
            <button
              type="button"
              onClick={() => setSettingsOpen(false)}
              aria-label={t('关闭')}
              title={t('关闭')}
              className="rounded-full p-0.5 text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="space-y-2">
            <div
              className={cn(
                'flex items-center gap-2',
                !micDevices.supported && 'opacity-50'
              )}
            >
              <span className="text-xs font-medium text-[var(--md-sys-color-on-surface)]">
                {t('回声消除')}
              </span>
              <Switch
                className="ml-auto"
                checked={micDevices.echoCancellation}
                disabled={!micDevices.supported}
                aria-label={t('回声消除')}
                onChange={(event) =>
                  micDevices.setEchoCancellation(event.target.checked)
                }
              />
            </div>
            <div
              className={cn(
                'flex items-center gap-2',
                !micDevices.supported && 'opacity-50'
              )}
            >
              <span className="text-xs font-medium text-[var(--md-sys-color-on-surface)]">
                {t('降噪')}
              </span>
              <Switch
                className="ml-auto"
                checked={micDevices.noiseSuppression}
                disabled={!micDevices.supported}
                aria-label={t('降噪')}
                onChange={(event) =>
                  micDevices.setNoiseSuppression(event.target.checked)
                }
              />
            </div>
          </div>
        </div>
      )}

      {/* 麦克风设备 */}
      {micDevices.supported && (
        <div className="mb-1.5 rounded-[var(--md-sys-radius-small)] bg-[var(--glass-bg)] px-2 py-1.5">
          <div className="mb-0.5 flex items-center gap-1.5">
            <span className="text-xs font-medium text-[var(--md-sys-color-on-surface)]">
              {t('麦克风设备')}
            </span>
            <button
              type="button"
              onClick={() => void micDevices.refresh()}
              disabled={micDevices.loading}
              title={t('刷新麦克风列表')}
              aria-label={t('刷新麦克风列表')}
              className="ml-auto rounded-full p-0.5 text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)] disabled:opacity-50"
            >
              <RefreshCw
                className={cn('h-3 w-3', micDevices.loading && 'animate-spin')}
              />
            </button>
          </div>
          <select
            value={micDevices.selectedId}
            onChange={(event) => micDevices.select(event.target.value)}
            disabled={micDevices.loading && micDevices.devices.length === 0}
            aria-label={t('麦克风设备')}
            className="zen-input-glow w-full rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline)] bg-[var(--md-sys-color-surface-container-high)] px-2 py-1 text-xs text-[var(--md-sys-color-on-surface)] focus:border-[var(--md-sys-color-primary)] focus:outline-none disabled:opacity-60"
          >
            <option value="">{t('系统默认麦克风')}</option>
            {micDevices.devices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
              </option>
            ))}
          </select>
          {micDevices.loading && micDevices.devices.length === 0 && (
            <p className="mt-1 text-[11px] text-[var(--md-sys-color-on-surface-variant)]">
              {t('正在读取麦克风列表…')}
            </p>
          )}
          {micDevices.error && (
            <p className="mt-1 text-[11px] text-[var(--md-sys-color-error)]">
              {micDevices.error}
            </p>
          )}
        </div>
      )}

      {/* 全局音量 */}
      {joined && (
        <div className="mb-1.5 rounded-[var(--md-sys-radius-small)] bg-[var(--glass-bg)] px-2 py-1.5">
          <div className="mb-0.5 text-xs font-medium text-[var(--md-sys-color-on-surface)]">
            {t('全局音量')}
          </div>
          <div className="flex items-center gap-2">
            <Slider
              size="sm"
              showValue={false}
              value={Math.round(globalVolume * 100)}
              min={0}
              max={100}
              step={1}
              onChange={(v) => setGlobalVolume(v / 100)}
              className="flex-1"
            />
            <span className="w-9 text-right text-xs font-medium tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
              {Math.round(globalVolume * 100)}%
            </span>
          </div>
        </div>
      )}

      {/* 麦克风音量对所有远端用户生效 */}
      {joined && (
        <div className="mb-1.5 rounded-[var(--md-sys-radius-small)] bg-[var(--glass-bg)] px-2 py-1.5">
          <div className="mb-0.5 text-xs font-medium text-[var(--md-sys-color-on-surface)]">
            {t('麦克风音量')}
          </div>
          <div className="flex items-center gap-2">
            <Slider
              size="sm"
              showValue={false}
              value={Math.round(micVolume * 100)}
              min={0}
              max={100}
              step={1}
              onChange={(v) => setMicVolume(v / 100)}
              className="flex-1"
            />
            <span className="w-9 text-right text-xs font-medium tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
              {Math.round(micVolume * 100)}%
            </span>
          </div>
        </div>
      )}

      {/* 成员列表 */}
      {joined && memberCount > 0 && (
        <div className="mb-2 flex-1 space-y-1.5 overflow-y-auto pr-1">
          {members.map((member) => {
            const me = isMe(member.id)
            const peerVolume = peerVolumes.get(member.id) ?? 1
            const levelKey = me ? 'self' : member.id
            const audioLevel = audioLevels.get(levelKey) ?? 0
            const memberMuted = voiceMutedIds.has(member.id)
            return (
              <div
                key={member.id}
                className="rounded-[var(--md-sys-radius-small)] bg-[var(--glass-bg)] px-2 py-1.5"
              >
                <div className="flex items-center gap-2">
                  <div
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
                    style={{
                      backgroundColor: me
                        ? 'var(--md-sys-color-primary-container)'
                        : 'var(--md-sys-color-surface-container-high)',
                      color: me
                        ? 'var(--md-sys-color-on-primary-container)'
                        : 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    {me ? (
                      micEnabled ? (
                        <Mic className="h-3 w-3" />
                      ) : (
                        <MicOff className="h-3 w-3" />
                      )
                    ) : (
                      <Users className="h-3 w-3" />
                    )}
                  </div>
                  <span
                    className={cn(
                      'shrink-0 truncate text-xs font-medium',
                      memberMuted
                        ? 'text-[var(--md-sys-color-error)]'
                        : 'text-[var(--md-sys-color-on-surface)]'
                    )}
                    title={memberMuted ? t('已被语音禁言') : undefined}
                  >
                    {displayName(member, me)}
                  </span>
                  {memberMuted && (
                    <VolumeX className="h-3 w-3 shrink-0 text-[var(--md-sys-color-error)]" />
                  )}
                  {/* 实时音量条 */}
                  <div className="flex h-1.5 flex-1 items-center overflow-hidden rounded-full bg-[var(--md-sys-color-surface-container-high)]">
                    <div
                      className="h-full rounded-full transition-[width] duration-75"
                      style={{
                        width: `${Math.max(2, audioLevel * 100)}%`,
                        backgroundColor:
                          audioLevel > 0.05
                            ? 'var(--md-sys-color-primary)'
                            : 'var(--md-sys-color-outline)',
                      }}
                    />
                  </div>
                  {me && !micEnabled && (
                    <MicOff className="h-3 w-3 text-[var(--md-sys-color-error)]" />
                  )}
                  {!me && (
                    <button
                      onClick={() =>
                        setEditingPeer((prev) =>
                          prev === member.id ? null : member.id
                        )
                      }
                      className={cn(
                        'rounded-full p-1 transition-colors',
                        editingPeer === member.id
                          ? 'bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]'
                          : 'text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-highest)]'
                      )}
                    >
                      <Volume2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {/* 语音管理按钮 */}
                  {canManageVoice && !me && (
                    <>
                      <button
                        onClick={() => {
                          void muteVoiceMember(member.id, !memberMuted).then(
                            (res) => {
                              if (!res.success && res.message) {
                                message.error(res.message)
                              }
                            }
                          )
                        }}
                        className="rounded-full p-1 text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]"
                        title={memberMuted ? t('解除语音禁言') : t('语音禁言')}
                      >
                        {memberMuted ? (
                          <Volume2 className="h-3.5 w-3.5" />
                        ) : (
                          <VolumeX className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        onClick={() => {
                          void kickVoiceMember(member.id).then((res) => {
                            if (res.success) {
                              message.success(
                                t('已将 {{value}} 移出语音', {
                                  value: displayName(member, false),
                                })
                              )
                            } else if (res.message) {
                              message.error(res.message)
                            }
                          })
                        }}
                        className="rounded-full p-1 text-[var(--md-sys-color-on-surface-variant)] transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]"
                        title={t('移出语音')}
                      >
                        <UserX className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                </div>
                {!me && editingPeer === member.id && (
                  <div className="mt-2">
                    <Slider
                      size="sm"
                      label={t('单独音量')}
                      value={Math.round(peerVolume * 100)}
                      min={0}
                      max={100}
                      step={1}
                      valueFormatter={(v) => `${v}%`}
                      onChange={(v) => setPeerVolume(member.id, v / 100)}
                    />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* 未加入提示 */}
      {!joined && !joining && (
        <div className="mb-3 text-center text-xs text-[var(--md-sys-color-on-surface-variant)]">
          {unavailable
            ? t('语音服务当前不可用（媒体端口未就绪），请稍后再试')
            : t('点击加入即可与房间内其他观众语音交流')}
        </div>
      )}

      {/* 操作按钮 */}
      <div className="flex gap-2">
        {joined ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              className="flex-1 whitespace-nowrap"
              icon={
                micEnabled ? (
                  <Mic className="h-3.5 w-3.5" />
                ) : (
                  <MicOff className="h-3.5 w-3.5" />
                )
              }
              onClick={toggleMic}
            >
              {micEnabled ? t('静音') : t('取消静音')}
            </Button>
            <Button
              variant={monitorEnabled ? 'primary' : 'secondary'}
              size="sm"
              icon={<Headphones className="h-3.5 w-3.5" />}
              onClick={toggleMonitor}
              title={monitorEnabled ? t('关闭反送') : t('开启反送')}
            />
            <Button
              variant="danger"
              size="sm"
              className="flex-1"
              icon={<PhoneOff className="h-3.5 w-3.5" />}
              onClick={leave}
            >
              {t('断开')}
            </Button>
          </>
        ) : (
          <Button
            variant="primary"
            size="sm"
            block
            loading={joining}
            disabled={unavailable}
            icon={<Phone className="h-3.5 w-3.5" />}
            onClick={join}
          >
            {t('加入语音')}
          </Button>
        )}
      </div>
    </div>
  )

  if (embedded) return panel

  return createPortal(
    <div
      className={cn(
        'fixed bottom-6 right-6 flex flex-col items-end gap-3',
        // 展开时压过 Live2D 宿主层（z-60）的入口圆钮，否则圆钮会贴在面板上
        // 折叠时只是 48px 圆钮，保持 z-40
        expanded ? 'z-[70]' : 'z-40',
        'transition-all duration-300'
      )}
    >
      {/* 展开的语音面板 */}
      {expanded && panel}

      {/* 悬浮触发按钮 */}
      {!expanded && (
        <button
          onClick={() => setExpanded(true)}
          className={cn(
            'glass-card flex h-12 w-12 items-center justify-center rounded-full shadow-lg transition-all duration-200',
            'hover:scale-105 hover:shadow-xl active:scale-95',
            joined && 'ring-2 ring-[var(--md-sys-color-primary)]'
          )}
          style={{
            backgroundColor: joined
              ? 'var(--md-sys-color-primary-container)'
              : 'var(--glass-bg)',
            color: joined
              ? 'var(--md-sys-color-on-primary-container)'
              : 'var(--md-sys-color-on-surface)',
          }}
          title={t('语音聊天')}
        >
          {joined ? (
            micEnabled ? (
              <Mic className="h-5 w-5" />
            ) : (
              <MicOff className="h-5 w-5" />
            )
          ) : (
            <Headphones className="h-5 w-5" />
          )}
          {joined && memberCount > 1 && (
            <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--md-sys-color-primary)] px-1 text-[10px] font-medium text-[var(--md-sys-color-on-primary)]">
              {memberCount}
            </span>
          )}
        </button>
      )}
    </div>,
    document.body
  )
}
