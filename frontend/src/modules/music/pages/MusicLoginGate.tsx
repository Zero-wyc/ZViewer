/** NCM 需登录页面的提示卡：按钮经 store 打开共享登录弹窗 */
import { UserRound } from 'lucide-react'
import { useMusicStore } from '../store'
import { t } from '@/i18n'

export function MusicLoginGate({ hint }: { hint?: string }) {
  const setLoginModalOpen = useMusicStore((s) => s.setLoginModalOpen)
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-24">
      <div
        className="flex h-14 w-14 items-center justify-center rounded-full"
        style={{
          backgroundColor:
            'color-mix(in srgb, var(--md-sys-color-on-surface) 6%, transparent)',
        }}
      >
        <UserRound
          className="h-7 w-7 opacity-50"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        />
      </div>
      <span className="text-base font-medium text-[var(--md-sys-color-on-surface)]">
        {t('请先登录网易云音乐')}
      </span>
      {hint && (
        <span className="text-sm text-[var(--md-sys-color-on-surface-variant)]">
          {hint}
        </span>
      )}
      <button
        type="button"
        className="mt-1 px-4 py-1.5 text-sm font-medium text-[var(--md-sys-color-surface)] transition-opacity hover:opacity-80"
        style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
        onClick={() => setLoginModalOpen(true)}
      >
        {t('扫码登录')}
      </button>
    </div>
  )
}

/** 页面区块头，手机端黑条收缩为文字宽度防小屏溢出 */
export function PageBlockHeader({
  titleEN,
  titleCN,
  children,
}: {
  titleEN: string
  titleCN: string
  /** 头部右侧附加内容（如刷新按钮） */
  children?: React.ReactNode
}) {
  return (
    <div>
      <div className="flex items-center">
        <span
          className="mr-1.5 w-[20vw] min-w-[140px] shrink-0 py-px pl-1 text-[10px] font-bold uppercase tracking-widest max-md:w-auto max-md:min-w-0 max-md:pr-2"
          style={{
            backgroundColor: 'var(--md-sys-color-on-surface)',
            color: 'var(--md-sys-color-surface)',
            whiteSpace: 'nowrap',
          }}
        >
          {titleEN}
        </span>
        <span
          className="h-px flex-1"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-on-surface) 30%, transparent)',
          }}
        />
        {children}
      </div>
      <h3 className="mt-1 text-2xl font-bold leading-relaxed text-[var(--md-sys-color-on-surface)]">
        {titleCN}
      </h3>
    </div>
  )
}
