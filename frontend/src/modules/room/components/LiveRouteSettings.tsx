/**
 * 直播播放线路设置（B站 直播 / Twitch 直播共用同一套样式）
 *
 * CLI 线路各端直连 CDN（直播每观众一条流，中转带宽随人数线性增长）；
 * 中转由服务器转发媒体流，B站 侧还会注入 Referer。
 * serverProxy 是历史字段名：false 现表示 CLI；线路写回影片属性全房间一致，房主可改。
 *
 * 两个平台共用组件而不是各写一份：线路语义完全一致，只有文案和
 * 「切换后重载哪个源」不同，靠 sourceType 区分。
 */
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Settings2, Signal } from 'lucide-react'
import { message } from '@/components/ui/message'
import { useRoomStore } from '@/store/roomStore'
import { useCliAgentStore } from '@/store/cliAgentStore'
import { isTwitchVodUrl } from '@/modules/twitch/live'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

export type LiveRouteSourceType = 'bilibili' | 'twitch'

export interface LiveRouteSettingsProps {
  movieId: number
  /** 当前用户是否为房主（决定线路是否可切换） */
  isHost: boolean
  /** 决定折叠头标题、提示文案与切换后的重载动作 */
  sourceType: LiveRouteSourceType
}

export function LiveRouteSettings({
  movieId,
  isHost,
  sourceType,
}: LiveRouteSettingsProps) {
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  // 目标线路用 ref 暂存，等 movie-list 广播更新 serverProxy 后再触发重载
  const pendingRouteRef = useRef<boolean | null>(null)
  const movie = useRoomStore((s) => s.movies.find((m) => m.id === movieId))
  const roomId = useRoomStore((s) => s.roomId)
  const currentMovieId = useRoomStore((s) => s.currentMovieId)
  const updateMovie = useRoomStore((s) => s.updateMovie)
  const isTwitch = sourceType === 'twitch'
  // 两个重载动作语义一致（计数器递增），只是消费方不同
  const reloadSource = useRoomStore((s) =>
    isTwitch ? s.triggerMovieSourceReload : s.triggerReloadBilibili
  )
  // agents 非空表示本机 CLI 已连接（与播放层同源）
  const cliReady = useCliAgentStore((s) => s.agents.length > 0)

  const serverProxy = movie?.serverProxy === true

  // 广播到达后再重载，才能解析出新线路
  useEffect(() => {
    const target = pendingRouteRef.current
    if (target === null || serverProxy !== target) return
    pendingRouteRef.current = null
    if (movieId === currentMovieId) reloadSource()
  }, [serverProxy, movieId, currentMovieId, reloadSource])

  if (!movie) return null

  // 缺省 false 仅表示房主主动选了 CLI
  const disabled = !isHost || saving

  const applyRoute = async (next: boolean) => {
    if (disabled || !roomId || next === serverProxy) return
    setSaving(true)
    // 必须在请求前登记：广播可能早于 PUT 响应，错过就不再触发重载
    pendingRouteRef.current = next
    try {
      await updateMovie(roomId, movieId, { serverProxy: next })
      if (!next && !cliReady) {
        message.warning(
          t('本机未检测到 CLI，将退回服务器中转；启动 ZViewer CLI 后自动生效')
        )
      } else {
        message.success(
          next
            ? t('已切回服务器中转，观众将经本服务器拉流')
            : t('已切换为 CLI 线路，媒体流由各端本地 CLI 直连')
        )
      }
    } catch (err) {
      pendingRouteRef.current = null
      console.error('[LiveRouteSettings] update route error:', err)
      message.error(err instanceof Error ? err.message : t('切换播放线路失败'))
    } finally {
      setSaving(false)
    }
  }

  // 往期直播是点播，折叠头不能写「直播」
  const isTwitchVod = isTwitch && isTwitchVodUrl(movie.url)
  const title = isTwitch
    ? isTwitchVod
      ? t('Twitch 往期直播')
      : t('Twitch 直播')
    : t('B站解析设置')
  const cliHint = isTwitch
    ? t(
        '媒体流由各端本地 ZViewer CLI 直连 Twitch，服务器不转发；要求本机网络可访问 Twitch'
      )
    : t(
        '媒体流由各端本地 ZViewer CLI 直连 B站，服务器不转发；未开 CLI 的一端会自动退回中转'
      )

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
          {title}
        </span>
        <span className="flex items-center gap-1">
          <span className="text-[9px]">{serverProxy ? t('中转') : 'CLI'}</span>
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
          <div
            className="rounded-[var(--md-sys-shape-corner)] p-1.5"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container-high)',
            }}
          >
            <div className="flex items-center gap-1.5">
              <div
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md"
                style={{
                  background:
                    'linear-gradient(135deg, color-mix(in srgb, var(--md-sys-color-tertiary) 22%, transparent), color-mix(in srgb, var(--md-sys-color-secondary) 18%, transparent))',
                }}
              >
                <Signal
                  className="h-3 w-3"
                  style={{ color: 'var(--md-sys-color-tertiary)' }}
                />
              </div>
              <div className="flex min-w-0 flex-1 flex-col">
                <span
                  className="text-[10px] font-bold leading-tight"
                  style={{ color: 'var(--md-sys-color-on-surface)' }}
                >
                  {t('播放线路')}
                </span>
                <span
                  className="text-[8px] font-medium uppercase tracking-wide"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  STREAM ROUTE
                </span>
              </div>
              <span
                className="text-[9px] font-medium"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {serverProxy ? t('中转') : 'CLI'}
              </span>
            </div>

            <div className="mt-1.5 grid grid-cols-2 gap-1">
              <button
                type="button"
                disabled={disabled}
                onClick={() => void applyRoute(false)}
                className={cn(
                  'rounded-md py-1 text-[10px] font-semibold transition-all disabled:opacity-50',
                  !serverProxy
                    ? 'bg-[var(--md-sys-color-primary)] text-[var(--md-sys-color-on-primary)] shadow-sm'
                    : 'bg-[var(--md-sys-color-surface-container)] text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-highest)]'
                )}
              >
                CLI
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => void applyRoute(true)}
                className={cn(
                  'rounded-md py-1 text-[10px] font-semibold transition-all disabled:opacity-50',
                  serverProxy
                    ? 'bg-[var(--md-sys-color-primary)] text-[var(--md-sys-color-on-primary)] shadow-sm'
                    : 'bg-[var(--md-sys-color-surface-container)] text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-highest)]'
                )}
              >
                {t('中转')}
              </button>
            </div>

            <div
              className="mt-1 text-[9px] leading-snug"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              {!isHost
                ? t('播放线路由房主统一设置')
                : serverProxy
                  ? t('媒体流经本服务器转发；观众越多，服务器出口带宽占用越大')
                  : cliReady
                    ? cliHint
                    : t(
                        '未检测到本地 CLI：本机将退回服务器中转。启动 ZViewer CLI 后自动生效'
                      )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
