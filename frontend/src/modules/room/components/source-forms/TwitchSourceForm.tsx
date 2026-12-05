import { SingleLineInput } from './shared'
import { t } from '@/i18n'

interface TwitchSourceFormProps {
  url: string
  onChangeUrl: (value: string) => void
  /** 回车：与「添加」按钮同义（Twitch 一步解析入库） */
  onAdd: () => void
}

/**
 * Twitch 来源：地址输入。
 *
 * 与 B站 不同，Twitch 没有「先解析再选清晰度」的中间态——清晰度由播放器
 * 在 master 清单里自选，所以这里只有一个输入框，主按钮是「添加」。
 */
export function TwitchSourceForm({
  url,
  onChangeUrl,
  onAdd,
}: TwitchSourceFormProps) {
  return (
    <div className="flex gap-1.5">
      <SingleLineInput
        value={url}
        onChange={onChangeUrl}
        placeholder={t('Twitch 频道链接或频道名，如 twitch.tv/shroud')}
        onEnter={onAdd}
      />
    </div>
  )
}
