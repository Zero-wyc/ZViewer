import { Search } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { SingleLineInput } from './shared'
import { t } from '@/i18n'

interface TwitchSourceFormProps {
  url: string
  onChangeUrl: (value: string) => void
  /** 回车：与「添加」按钮同义（Twitch 一步解析入库） */
  onAdd: () => void
  /** 打开频道搜索弹窗（频道/主播，含离线主播与往期直播） */
  onOpenSearch: () => void
  disabled?: boolean
}

/**
 * Twitch 来源：地址输入 + 频道搜索。
 *
 * 与 B站 不同，Twitch 没有「先解析再选清晰度」的中间态——清晰度由播放器
 * 在 master 清单里自选，所以这里只有一个输入框，主按钮是「添加」。
 * 搜索按钮用于挑频道：直播中的直接加，离线的挑一场往期直播。
 */
export function TwitchSourceForm({
  url,
  onChangeUrl,
  onAdd,
  onOpenSearch,
  disabled,
}: TwitchSourceFormProps) {
  return (
    <div className="flex gap-1.5">
      <SingleLineInput
        value={url}
        onChange={onChangeUrl}
        placeholder={t('Twitch 频道链接、频道名或录播链接')}
        onEnter={onAdd}
      />
      <Button
        variant="secondary"
        size="sm"
        title={t('搜索 Twitch 频道')}
        disabled={disabled}
        onClick={onOpenSearch}
      >
        <Search className="h-4 w-4" />
      </Button>
    </div>
  )
}
