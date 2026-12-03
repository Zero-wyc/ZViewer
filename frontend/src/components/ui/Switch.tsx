import { cn } from '@/lib/utils'
import { DISABLED } from './tokens'

export interface SwitchProps extends Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'type'
> {
  label?: string
  /**
   * 色调：default 跟随主题主色；inverse 用于深色媒体面板（开=白轨+黑钮）
   * 深色面板上主色轨道对比度不足，因此单独留一档而不是靠外层覆盖样式
   */
  tone?: 'default' | 'inverse'
}

/** 开关：全站唯一实现，20×36 轨道 + 16px 圆钮，带键盘焦点环 */
export function Switch({
  label,
  className,
  checked,
  tone = 'default',
  disabled,
  ...props
}: SwitchProps) {
  const inverse = tone === 'inverse'

  // 描边用 border 而不是 ring：轨道自带内联 boxShadow（开态光晕/关态内阴影），
  // ring 也是 box-shadow，会被内联样式整个覆盖掉，看起来就是没有边。
  const trackOn = inverse
    ? 'border border-transparent bg-white'
    : 'border border-transparent bg-[var(--md-sys-color-primary)]'
  // 关闭态轨道与旋钮都要和面板拉开一档：只用 surface/outline-variant 时，
  // 深色主题下轨道与旋钮都会沉进背景，看起来像一颗悬空的白点。
  const trackOff = inverse
    ? 'border border-white/45 bg-white/20'
    : 'border border-[var(--md-sys-color-outline)] bg-[var(--md-sys-color-surface-container-highest)]'
  // 开启态用 on-primary 而非 surface：深色主题下 surface 也是深色，会和浅色轨道糊在一起
  const knob = inverse
    ? checked
      ? 'bg-black'
      : 'bg-white'
    : checked
      ? 'bg-[var(--md-sys-color-on-primary)]'
      : 'bg-[var(--md-sys-color-outline)]'

  return (
    <label
      className={cn(
        'group inline-flex items-center gap-2',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
        className
      )}
    >
      <div className="relative">
        <input
          type="checkbox"
          className="peer sr-only"
          checked={checked}
          disabled={disabled}
          {...props}
        />
        <div
          className={cn(
            'h-5 w-9 rounded-full transition-all duration-300 peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--md-sys-color-primary)] peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-[var(--md-sys-color-surface)]',
            checked ? trackOn : trackOff,
            DISABLED
          )}
          style={{
            boxShadow: inverse
              ? 'none'
              : checked
                ? '0 0 0 0 color-mix(in srgb, var(--md-sys-color-primary) 30%, transparent), 0 2px 6px -1px color-mix(in srgb, var(--md-sys-color-primary) 35%, transparent)'
                : 'inset 0 1px 2px rgba(0,0,0,0.08)',
          }}
        />
        <div
          className={cn(
            'absolute left-0.5 top-0.5 h-4 w-4 rounded-full shadow-sm',
            knob,
            checked ? 'zen-switch-knob-on' : 'zen-switch-knob-off'
          )}
          style={{ '--switch-travel': '16px' } as React.CSSProperties}
        />
      </div>
      {label && (
        <span
          className={cn(
            'text-sm transition-colors',
            inverse
              ? 'text-white/80 group-hover:text-white'
              : 'text-[var(--md-sys-color-on-surface-variant)] group-hover:text-[var(--md-sys-color-on-surface)]'
          )}
        >
          {label}
        </span>
      )}
    </label>
  )
}

Switch.displayName = 'Switch'
