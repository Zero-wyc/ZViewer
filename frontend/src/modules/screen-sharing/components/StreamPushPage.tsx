import { useEffect, useState } from 'react'
import { Radio } from 'lucide-react'
import { CopyButton } from '@/components/ui/CopyButton'
import { Text, Paragraph } from '@/components/ui/Typography'
import { Card } from '@/components/ui/Card'
import { getPublishConfiguration } from '../streamPushApi'
import { t } from '@/i18n'

interface StreamPushPageProps {
  roomId: string
  className?: string
  style?: React.CSSProperties
}

/** 房主端 OBS 推流页：展示 WHIP 服务器地址与 Bearer 令牌，以及 OBS 30+ 的配置步骤 */
export function StreamPushPage({
  roomId,
  className,
  style,
}: StreamPushPageProps) {
  const [publish, setPublish] = useState<{
    room: string
    server: string
    token: string
    error: string
  }>({ room: roomId, server: '', token: '', error: '' })

  useEffect(() => {
    const controller = new AbortController()
    void getPublishConfiguration(roomId, controller.signal)
      .then((config) => {
        if (!controller.signal.aborted)
          setPublish({
            room: roomId,
            server: config.server,
            token: config.token,
            error: '',
          })
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setPublish({
            room: roomId,
            server: '',
            token: '',
            error:
              error instanceof Error ? error.message : t('获取发布配置失败'),
          })
      })
    return () => controller.abort()
  }, [roomId])

  const whipServer = publish.room === roomId ? publish.server : ''
  const bearerToken = publish.room === roomId ? publish.token : ''
  // 切房间后上一间的错误提示不再显示（fetch 结果回来前的过渡态）
  const publishError = publish.room === roomId ? publish.error : ''

  return (
    <div
      className={`h-full min-h-0 overflow-y-auto p-6 space-y-4 ${className ?? ''}`}
      style={style}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Radio className="h-5 w-5 text-[var(--md-sys-color-primary)]" />
          <Text className="!text-white text-lg font-semibold">
            {t('OBS 推流模式')}
          </Text>
        </div>
      </div>

      <Card className="flex flex-col gap-3 p-4">
        <div className="flex flex-col gap-1">
          <Paragraph type="secondary" className="m-0 text-xs">
            {t('WHIP 服务器地址')}
          </Paragraph>
          <div className="flex items-center gap-2">
            <Text className="flex-1 truncate rounded px-3 py-1.5 font-mono text-sm">
              {whipServer}
            </Text>
            <CopyButton
              value={whipServer}
              label={t('复制地址')}
              successMessage={t('服务器地址已复制')}
              size="sm"
              variant="ghost"
            />
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <Paragraph type="secondary" className="m-0 text-xs">
            {t('Bearer Token')}
          </Paragraph>
          <div className="flex items-center gap-2">
            <Text className="flex-1 truncate rounded px-3 py-1.5 font-mono text-sm">
              {bearerToken}
            </Text>
            <CopyButton
              value={bearerToken}
              label={t('复制令牌')}
              successMessage={t('令牌已复制')}
              size="sm"
              variant="ghost"
            />
          </div>
          {!bearerToken && (
            <Paragraph type="danger" className="m-0 text-xs">
              {publishError || t('正在获取发布配置，请稍候')}
            </Paragraph>
          )}
        </div>
      </Card>

      <Card className="flex flex-col gap-2 p-4 text-sm">
        <Text className="font-semibold">{t('OBS 推流步骤')}</Text>
        <ol className="flex flex-col gap-1.5 pl-5 text-[var(--md-sys-color-on-surface-variant)]">
          <li>{t('需要 OBS Studio 30 或更高版本（支持 WHIP 输出）')}</li>
          <li>
            {t('打开 OBS「设置 → 直播」，服务选择「WHIP」')}
          </li>
          <li>{t('服务器填写上方 WHIP 服务器地址，Bearer Token 填写上方令牌')}</li>
          <li>
            {t(
              '打开「设置 → 输出 → 直播」：视频编码选择 H.264（x264 或硬件编码器），音频编码选择 Opus'
            )}
          </li>
          <li>
            {t(
              '关闭分层编码（Simulcast / 多路输出），关键帧间隔设为 1～2 秒'
            )}
          </li>
          <li>{t('点击 OBS 右下角「开始推流」')}</li>
          <li>{t('观众通过观看链接进入房间后会自动播放画面')}</li>
        </ol>
        <Paragraph type="secondary" className="m-0 mt-2 text-xs">
          {t(
            '提示：结束推流请在 OBS 中点击「停止推流」；切换到其他共享方式会立即断开 OBS 推流。'
          )}
        </Paragraph>
      </Card>
    </div>
  )
}
