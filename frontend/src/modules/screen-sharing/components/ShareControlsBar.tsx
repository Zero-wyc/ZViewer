import { Button } from '@/components/ui/Button'
import { Space } from '@/components/ui/Space'
import { Tag } from '@/components/ui/Tag'
import {
  Copy,
  Eye,
  EyeOff,
  PauseCircle,
  PlayCircle,
  Power,
  RefreshCw,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

interface ShareControlsBarProps {
  isPaused: boolean
  /** 只冻结本机预览，采集与发送照常 */
  previewPaused: boolean
  connected: boolean
  viewerCount: number
  connectionCount: number
  /** 中转时连接数不等于观众数 */
  relaying?: boolean
  closing: boolean
  onTogglePause: () => void
  onTogglePreview: () => void
  onCopyLink: () => void
  onClearAnnotations: () => void
  onClose: () => void
  /** 重启采集并重建连接 */
  onRefresh: () => void
  /** 静止 5s 或点画面后收起；隐藏时保留 DOM，仅淡出并屏蔽指针 */
  visible?: boolean
}

export function ShareControlsBar({
  isPaused,
  previewPaused,
  connected,
  viewerCount,
  connectionCount,
  relaying = false,
  closing,
  onTogglePause,
  onTogglePreview,
  onCopyLink,
  onClearAnnotations,
  onClose,
  onRefresh,
  visible = true,
}: ShareControlsBarProps): JSX.Element {
  return (
    <div
      className={cn(
        'vc-container absolute bottom-0 left-0 right-0 z-20 p-2 transition-all duration-200 ease-out',
        visible
          ? 'translate-y-0 opacity-100'
          : 'pointer-events-none translate-y-3 opacity-0'
      )}
      aria-hidden={!visible}
    >
      <div className="glass-strong rounded-xl px-2.5 py-2 shadow-lg">
        <Space className="w-full" wrap>
          <Button
            variant="secondary"
            icon={
              previewPaused ? (
                <Eye className="h-5 w-5" />
              ) : (
                <EyeOff className="h-5 w-5" />
              )
            }
            onClick={onTogglePreview}
            title={
              previewPaused
                ? t('恢复本机预览')
                : t('只暂停本机预览，观众不受影响')
            }
          >
            {previewPaused ? t('恢复预览') : t('暂停预览')}
          </Button>
          {isPaused ? (
            <Button
              variant="primary"
              icon={<PlayCircle className="h-5 w-5" />}
              onClick={onTogglePause}
              title={t('恢复向观众发送画面')}
            >
              {t('恢复共享')}
            </Button>
          ) : (
            <Button
              icon={<PauseCircle className="h-5 w-5" />}
              onClick={onTogglePause}
              title={t('暂停向所有观众发送画面')}
            >
              {t('暂停共享')}
            </Button>
          )}
          <Button
            variant="secondary"
            icon={<Copy className="h-5 w-5" />}
            onClick={onCopyLink}
          >
            {t('复制观看链接')}
          </Button>
          <Button variant="ghost" onClick={onClearAnnotations}>
            {t('清空批注')}
          </Button>
          <Button
            variant="secondary"
            icon={<RefreshCw className="h-5 w-5" />}
            onClick={onRefresh}
          >
            {t('刷新')}
          </Button>
          <Button
            variant="danger"
            icon={<Power className="h-5 w-5" />}
            loading={closing}
            onClick={onClose}
          >
            {t('结束共享')}
          </Button>
        </Space>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Tag color={connected ? 'success' : 'default'}>
            {connected ? t('已连接') : t('未连接')}
          </Tag>
          <Tag color="primary">{t('共享中')}</Tag>
          {isPaused && <Tag color="warning">{t('已暂停')}</Tag>}
          {!isPaused && <Tag color="cyan">{t('传输中')}</Tag>}
          {previewPaused && <Tag color="default">{t('预览已暂停')}</Tag>}
          <Tag color="purple">
            {t('在线观众：{{viewerCount}} / {{connectionCount}} 连接', {
              viewerCount,
              connectionCount,
            })}
          </Tag>
          {relaying && <Tag color="cyan">{t('服务器转发')}</Tag>}
        </div>
      </div>
    </div>
  )
}
