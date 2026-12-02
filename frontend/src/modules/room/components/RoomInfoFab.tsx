/** 一起听模式的房间状态悬浮按钮：挂在 TrafficPanel topSlot，点击展开状态面板 */
import { useState } from 'react'
import { ChevronDown, Settings } from 'lucide-react'
import { RoomInfoPanel } from './RoomInfoPanel'
import { SectionHeader } from '@/components/ui/SectionHeader'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

interface RoomInfoFabProps {
  roomId?: string
  isHost: boolean
}

export function RoomInfoFab({ roomId, isHost }: RoomInfoFabProps) {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="flex flex-col items-start gap-3 transition-all duration-300">
      {/* 展开的房间状态面板 */}
      {expanded && (
        <div
          className={cn(
            'glass-card flex max-h-[min(70vh,560px)] w-80 flex-col overflow-hidden p-3',
            'zen-modal-content-enter'
          )}
        >
          {/* 标题栏 */}
          <SectionHeader
            icon={<Settings className="h-4 w-4" />}
            title={t('房间状态')}
            subtitle="ROOM INFO"
            className="mb-2"
            extra={
              <IconButton
                size="sm"
                variant="ghost"
                shape="circle"
                tone="muted"
                onClick={() => setExpanded(false)}
                icon={<ChevronDown />}
                label={t('收起房间状态')}
              />
            }
          />

          {/* 内容可滚动，避免超出视口 */}
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <RoomInfoPanel roomId={roomId} isHost={isHost} />
          </div>
        </div>
      )}

      {/* 悬浮触发按钮 */}
      {!expanded && (
        <IconButton
          size="2xl"
          variant="glass"
          shape="circle"
          onClick={() => setExpanded(true)}
          icon={<Settings />}
          label={t('房间状态')}
          style={{
            backgroundColor: 'var(--glass-bg)',
            color: 'var(--md-sys-color-on-surface)',
          }}
        />
      )}
    </div>
  )
}
