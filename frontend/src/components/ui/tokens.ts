/**
 * 设计语言单一事实源：尺寸刻度、色调映射与可复用类名配方
 *
 * 所有控件（Button / IconButton / Tabs / Chip / Switch）都从这里取刻度，
 * 页面里不要再手写 `flex h-8 w-8 items-center justify-center` 这类组合——
 * 需要新尺寸时先加刻度，再复用。
 */

/** 表单控件高度（Button / Input / Select 共用）：32 / 40 / 48 */
export const CONTROL_HEIGHT = {
  sm: 'h-8',
  md: 'h-10',
  lg: 'h-12',
} as const

/** 图标按钮尺寸：盒子边长 + 字形边长（glyph 由 .zen-icon-btn 的 CSS 变量注入） */
export const ICON_BUTTON_SIZE = {
  /** 20px 盒 / 14px 字形：行内极小按钮 */
  xs: 'h-5 w-5 [--zen-icon-glyph:14px]',
  /** 24px 盒 / 16px 字形：列表行尾、面板小按钮 */
  sm: 'h-6 w-6 [--zen-icon-glyph:16px]',
  /** 28px 盒 / 16px 字形：默认，弹窗关闭、卡片工具栏 */
  md: 'h-7 w-7 [--zen-icon-glyph:16px]',
  /** 32px 盒 / 20px 字形：播放器工具栏 */
  lg: 'h-8 w-8 [--zen-icon-glyph:20px]',
  /** 40px 盒 / 20px 字形：工具条主按钮 */
  xl: 'h-10 w-10 [--zen-icon-glyph:20px]',
  /** 48px 盒 / 24px 字形：悬浮入口（与 Button lg 同高） */
  '2xl': 'h-12 w-12 [--zen-icon-glyph:24px]',
  /** 随视口高度缩放的播放器按钮（2.5vh，下限 20px）：侧边工具条 */
  fluid:
    'h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] [--zen-icon-glyph:max(2.5vh,20px)]',
  /** 卡片内歌手行（3.6vh，下限 28px） */
  'fluid-sm':
    'h-[max(3.6vh,28px)] w-[max(3.6vh,28px)] [--zen-icon-glyph:max(3.6vh,28px)]',
  /** 卡片主控制三键（5vh，下限 36px） */
  'fluid-lg':
    'h-[max(5vh,36px)] w-[max(5vh,36px)] [--zen-icon-glyph:max(5vh,36px)]',
} as const

export type ControlSize = keyof typeof CONTROL_HEIGHT
export type IconButtonSize = keyof typeof ICON_BUTTON_SIZE

/** 默认圆角与胶囊圆角 */
export const RADIUS = {
  /** 主题圆角（跟随 zen 主题的 --md-sys-shape-corner） */
  control: 'rounded-[var(--md-sys-shape-corner)]',
  /** 嵌套在控件内的小块，比外层小 2px，避免圆角互相顶住 */
  inner: 'rounded-[calc(var(--md-sys-shape-corner)-2px)]',
  pill: 'rounded-full',
} as const

/** 键盘焦点环：只在键盘导航时出现，鼠标点击不闪 */
export const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-sys-color-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--md-sys-color-surface)]'

/** 禁用态：统一半透明 + 去掉阴影，避免各处置灰程度不一 */
export const DISABLED = 'disabled:cursor-not-allowed disabled:opacity-50'

/** 图标色（tone） */
export const ICON_TONE = {
  /** 继承父级 color：工具栏/卡片自带色调时不要覆盖 */
  default: '',
  /** 次要信息：默认工具按钮 */
  muted: 'text-[var(--md-sys-color-on-surface-variant)]',
  /** 强制主文字色：不受容器 tone 影响（深色工具栏里要压住主色） */
  strong: 'text-[var(--md-sys-color-on-surface)]',
  /** 强调：已选中、已开启 */
  primary: 'text-[var(--md-sys-color-primary)]',
  /** 危险：删除、停止 */
  danger: 'text-[var(--md-sys-color-error)]',
} as const

export type IconTone = keyof typeof ICON_TONE

/**
 * 图标按钮外观：默认只用透明度与按压缩放反馈，
 * 面板内不叠阴影，避免和玻璃卡片的光晕打架。
 */
export const ICON_VARIANT = {
  /** 无底色：播放器悬浮条、标题栏图标 */
  plain: 'transition-opacity hover:opacity-70 active:scale-90',
  /** 悬停显浅底：弹窗关闭、卡片工具项 */
  ghost:
    'transition-colors hover:bg-[var(--md-sys-color-surface-container)] hover:text-[var(--md-sys-color-on-surface)] active:scale-95',
  /** 常驻浅底：分区工具条 */
  tonal:
    'bg-[var(--md-sys-color-surface-container)] transition-colors hover:bg-[var(--md-sys-color-surface-container-high)] active:scale-95',
  /** 玻璃悬浮：房间悬浮入口这类独立在画面上的按钮 */
  glass:
    'glass-card shadow-lg transition-transform duration-200 hover:scale-105 active:scale-95',
  /** 描边玻璃：顶栏等需要与背景分离的工具按钮 */
  outline:
    'border border-[var(--md-sys-color-outline)] bg-[var(--glass-bg)] transition-all duration-200 hover:bg-[var(--md-sys-color-surface-container-highest)] hover:scale-[1.02] active:scale-[0.98]',
  /** 危险操作：删除、断开 */
  danger:
    'transition-colors hover:bg-[color-mix(in_srgb,var(--md-sys-color-error)_12%,transparent)] active:scale-95',
} as const

export type IconVariant = keyof typeof ICON_VARIANT

/** 文本按钮层级（Button 组件的 variant 与之一一对应） */
export const BUTTON_VARIANT_HINT = {
  primary: '页面主操作，一屏最多一个',
  secondary: '常规操作，默认层级',
  ghost: '轻量操作，悬浮才显底',
  danger: '不可逆操作，需二次确认',
} as const
