/**
 * 影片级播放设置（影片卡片内）：服务器中转与浏览器转码
 * 改动写回影片记录并广播，仅在播影片立即重解析/重挂载；Emby/Jellyfin 用 directLink 取反
 */
import { useState } from 'react'
import {
  ChevronDown,
  Cpu,
  Network,
  Settings2,
  type LucideIcon,
} from 'lucide-react'
import { Switch } from '@/components/ui'
import { message } from '@/components/ui/message'
import { useRoomStore } from '@/store/roomStore'
import { getEmbyApiMovieSource } from '@/modules/emby/embyApi'
import {
  canSwitchEmbyPlayback,
  getEmbyMediaSourceId,
} from '@/modules/emby/playbackMode'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

interface SwitchCardProps {
  icon: LucideIcon
  title: string
  subtitle: string
  hint: string
  checked: boolean
  disabled?: boolean
  onToggle: () => void
}

/** 开关子卡：图标 + 标题 + 开关 + 状态说明；状态由开关与描边体现 */
function SwitchCard({
  icon: Icon,
  title,
  subtitle,
  hint,
  checked,
  disabled = false,
  onToggle,
}: SwitchCardProps) {
  return (
    <div
      className="rounded-[var(--md-sys-shape-corner)] p-1.5"
      style={{
        backgroundColor: 'var(--md-sys-color-surface-container-high)',
        border: checked
          ? '1px solid color-mix(in srgb, var(--md-sys-color-primary) 38%, transparent)'
          : '1px solid transparent',
      }}
    >
      <div className="flex items-center gap-1.5">
        <div
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)]"
          style={{
            backgroundColor: 'var(--md-sys-color-secondary-container)',
            color: 'var(--md-sys-color-on-secondary-container)',
          }}
        >
          <Icon className="h-3 w-3" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <span
            className="text-[10px] font-bold leading-tight"
            style={{ color: 'var(--md-sys-color-on-surface)' }}
          >
            {title}
          </span>
          <span
            className="text-[8px] font-medium uppercase tracking-wide"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {subtitle}
          </span>
        </div>
        <Switch
          checked={checked}
          disabled={disabled}
          onChange={() => onToggle()}
          aria-label={title}
          className="shrink-0"
        />
      </div>
      <div
        className="mt-1 text-[9px] leading-snug"
        style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
      >
        {hint}
      </div>
    </div>
  )
}

export interface MovieRuntimeSettingsProps {
  movieId: number
  /** 当前用户是否为房主（决定开关是否可操作） */
  isHost: boolean
}

export function MovieRuntimeSettings({
  movieId,
  isHost,
}: MovieRuntimeSettingsProps) {
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const movie = useRoomStore((s) => s.movies.find((m) => m.id === movieId))
  const roomId = useRoomStore((s) => s.roomId)
  const currentMovieId = useRoomStore((s) => s.currentMovieId)
  const updateMovie = useRoomStore((s) => s.updateMovie)
  const triggerMovieSourceReload = useRoomStore(
    (s) => s.triggerMovieSourceReload
  )

  if (!movie) return null

  // 内网 Emby/Jellyfin 只能中转；其余地址可切换。
  // Twitch 直播不走这里——它与 B站 直播共用 LiveRouteSettings 的「播放线路」面板。
  const showServerProxy =
    movie.sourceType === 'anime' ||
    movie.sourceType === 'kazumi' ||
    movie.sourceType === 'anich' ||
    movie.sourceType === 'cms' ||
    canSwitchEmbyPlayback(movie)
  const isEmbyLike =
    movie.sourceType === 'emby' || movie.sourceType === 'jellyfin'
  const serverProxy = isEmbyLike
    ? movie.directLink !== true
    : movie.serverProxy === true
  // 缺省视为开启，与引擎的 !== false 语义一致
  const playsvideoEnabled = movie.playsvideoEnabled !== false

  const routeLabel = serverProxy ? t('中转') : t('直连')

  const summary = [
    showServerProxy ? routeLabel : null,
    playsvideoEnabled ? t('转码') : t('原生'),
  ]
    .filter(Boolean)
    .join(' · ')

  const applySetting = async (patch: {
    serverProxy?: boolean
    playsvideoEnabled?: boolean
  }) => {
    if (!isHost || !roomId || saving) return
    setSaving(true)
    try {
      if (isEmbyLike && patch.serverProxy !== undefined) {
        const api = movie.sourceType as 'emby' | 'jellyfin'
        const source = await getEmbyApiMovieSource(
          api,
          movieId,
          getEmbyMediaSourceId(movie.url)
        )
        const directLink = !patch.serverProxy
        // url 存稳定代理地址：直链含上游令牌（api_key），只在播放时由
        // movie-source 按 directLink 实时解析，不能固化进库与广播
        const url = source.videoUrl
        if (!url) throw new Error(t('未取得影片播放地址'))
        await updateMovie(roomId, movieId, {
          directLink,
          url,
          format: source.format,
          ...(source.audioCodec ? { audioCodec: source.audioCodec } : {}),
        })
      } else {
        await updateMovie(roomId, movieId, patch)
      }
      // 仅在播影片即时重解析/重挂载，其余下次加载生效
      if (movieId === currentMovieId) {
        triggerMovieSourceReload()
      }
    } catch (err) {
      console.error('[MovieRuntimeSettings] update setting error:', err)
      message.error(err instanceof Error ? err.message : t('切换播放设置失败'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="w-full">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between rounded-[var(--md-sys-shape-corner)] px-1.5 py-1 text-[10px] transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]"
        style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        aria-expanded={expanded}
      >
        <span className="flex items-center gap-1 font-medium">
          <Settings2 className="h-3 w-3" />
          {t('播放设置')}
        </span>
        <span className="flex items-center gap-1">
          <span className="text-[9px]">{summary}</span>
          <ChevronDown
            className={cn(
              'h-3 w-3 transition-transform',
              expanded && 'rotate-180'
            )}
          />
        </span>
      </button>
      {expanded && (
        <div
          className="mt-1 flex flex-col gap-2.5 rounded-[var(--md-sys-shape-corner)] p-2"
          style={{
            backgroundColor: 'var(--md-sys-color-surface-container)',
            border: '1px solid var(--md-sys-color-outline-variant)',
          }}
        >
          {showServerProxy && (
            <SwitchCard
              icon={Network}
              title={t('服务器中转')}
              subtitle="SERVER RELAY"
              checked={serverProxy}
              disabled={!isHost || saving}
              onToggle={() => void applySetting({ serverProxy: !serverProxy })}
              hint={
                !isHost
                  ? t('由房主统一管理')
                  : serverProxy
                    ? t('媒体流经服务器转发，可绕过防盗链限制')
                    : t('直连源站，不占用服务器带宽')
              }
            />
          )}
          <SwitchCard
            icon={Cpu}
            title={t('浏览器转码')}
            subtitle="BROWSER TRANSCODE"
            checked={playsvideoEnabled}
            disabled={!isHost || saving}
            onToggle={() =>
              void applySetting({ playsvideoEnabled: !playsvideoEnabled })
            }
            hint={
              !isHost
                ? t('由房主统一管理')
                : playsvideoEnabled
                  ? t('MKV / DTS 等非常规格式由浏览器重封装后播放')
                  : t('强制原生播放，浏览器不支持的编码会没有画面或声音')
            }
          />
        </div>
      )}
    </div>
  )
}
