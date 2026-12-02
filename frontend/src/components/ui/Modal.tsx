import { useState } from 'react'
import { Maximize2, Minimize2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from './Button'
import { ModalShell } from './ModalShell'
import { IconButton } from './IconButton'
import { t } from '@/i18n'

export interface ModalProps {
  open: boolean
  onClose: () => void
  title?: React.ReactNode
  children?: React.ReactNode
  footer?: React.ReactNode
  className?: string
  /** 在关闭按钮旁显示网页全屏按钮 */
  fullscreenable?: boolean
  /** 挂载容器，默认 document.body；原生全屏时需指向全屏子树 */
  container?: HTMLElement | null
}

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  className,
  fullscreenable = false,
  container,
}: ModalProps) {
  const [webFullscreen, setWebFullscreen] = useState(false)

  // 关闭时复位全屏态
  const handleClose = () => {
    setWebFullscreen(false)
    onClose()
  }

  return (
    <ModalShell
      open={open}
      onClose={handleClose}
      align="center"
      container={container}
      outerClassName={webFullscreen ? 'p-0' : undefined}
      className={cn(
        'flex flex-col p-6',
        // 网页全屏铺满视口，忽略传入的宽高类
        webFullscreen
          ? 'h-full max-h-full w-full max-w-none rounded-none'
          : cn('w-full max-w-md', className)
      )}
      style={{ maxHeight: webFullscreen ? '100vh' : 'calc(100vh - 2rem)' }}
    >
      <div className="flex shrink-0 items-start justify-between">
        {title ? (
          <h3 className="text-lg font-semibold text-[var(--md-sys-color-on-surface)]">
            {title}
          </h3>
        ) : (
          <span />
        )}
        <div className="flex shrink-0 items-center gap-1">
          {fullscreenable && (
            <IconButton
              size="md"
              variant="ghost"
              tone="muted"
              onClick={() => setWebFullscreen((v) => !v)}
              icon={webFullscreen ? <Minimize2 /> : <Maximize2 />}
              label={webFullscreen ? t('退出网页全屏') : t('网页全屏')}
            />
          )}
          <IconButton
            size="md"
            variant="ghost"
            tone="muted"
            onClick={handleClose}
            icon={<X />}
            label={t('关闭')}
          />
        </div>
      </div>
      {/* 内容超高时滚动，不裁切 */}
      <div className="mt-4 flex min-h-0 flex-1 flex-col overflow-y-auto text-sm text-[var(--md-sys-color-on-surface-variant)]">
        {children}
      </div>
      {footer && (
        <div className="mt-6 flex shrink-0 items-center justify-end gap-3">
          {footer}
        </div>
      )}
    </ModalShell>
  )
}

export interface ConfirmModalProps extends Omit<ModalProps, 'footer'> {
  okText?: string
  cancelText?: string
  onOk?: () => void
  onCancel?: () => void
  confirmLoading?: boolean
}

export function ConfirmModal({
  okText = t('确认'),
  cancelText = t('取消'),
  onOk,
  onCancel,
  confirmLoading,
  ...modalProps
}: ConfirmModalProps) {
  return (
    <Modal
      {...modalProps}
      footer={
        <>
          <Button
            variant="secondary"
            onClick={onCancel ?? modalProps.onClose}
            disabled={confirmLoading}
          >
            {cancelText}
          </Button>
          <Button
            variant="primary"
            onClick={onOk}
            loading={confirmLoading}
            disabled={confirmLoading}
          >
            {okText}
          </Button>
        </>
      }
    />
  )
}
