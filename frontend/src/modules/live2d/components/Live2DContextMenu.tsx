import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AppWindow,
  Hand,
  Move,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { Slider } from '@/components/ui/Slider'
import { Switch } from '@/components/ui/Switch'
import { t } from '@/i18n'
import type { ModelExpressionEntry, ModelMotionGroup } from '../core/model-meta'
import { PEER_SCALE_MAX, PEER_SCALE_MIN } from '../core/peer-scale'

// 右键角色弹出的**快捷菜单**。
//
// 它只放"看片时想顺手改一下"的东西：表情、大小、动捕开关、拖拽位置。
// 模型选择不在里面——那是一个带清单、上传、删除、自定义地址的面板，贴在光标
// 上会盖掉半屏画面，而且和设置弹窗里的同一份功能重复投影（以前两边各有一份，
// 状态参数要在两处搬三十多个，改一处忘一处就是 bug）。
//
// 为什么是右键而不是一个常驻按钮：这套设置只跟「我自己的角色」有关，而角色
// 本身就在画面里——对着它右键是最短的路径。右下角另有常驻圆钮兜底（模型加载
// 失败、命中漏判时右键打不中），两者都指向同一个「角色设置」。
//
// 位置与视觉沿用房间页的玻璃语言（glass-strong + --md-sys-color-*），与
// 视频统计菜单同一套写法：portal 到 body、fixed 定位、按视口夹紧。
// 夹紧用的是**实测内容高度**（useLayoutEffect 量 scrollHeight），不是估算值——
// 这个菜单展开表情/动作后动辄 600+，按固定 440 算落点会把底部按钮挤到窗口外。
//
// z-[120] 是算出来的：视频控制条 80、评论浮层 85、一起听面板 100；
// 全屏时宿主自己被抬到 110，菜单必须再高一层。

export interface Live2DContextMenuProps {
  open: boolean
  /** 光标位置（视口坐标） */
  position: { x: number; y: number }
  onClose: () => void
  /** 挂载容器（原生全屏时要进全屏子树，见 Live2DSettingsModal 的说明） */
  container?: HTMLElement | null
  /** 当前生效模型的显示名（统一角色时是房间定的那个） */
  modelLabel: string
  expressions: ModelExpressionEntry[]
  /**
   * 当前模型可用的动作组（已排除待机）。
   *
   * 与表情一样来自 model3.json，所以模型还在加载时也能点——点了引擎那边
   * 可能还没准备好，`motion()` 会静默失败，不值得为此禁用一个马上就可用的入口。
   */
  motions: ModelMotionGroup[]
  myScale: number
  faceTracking: { on: boolean; busy: boolean; error: string }
  /** 房主是否允许成员开动捕 */
  allowFace: boolean
  /** 房主已统一角色：模型换不了，这里只说明一句 */
  unified: boolean
  /**
   * 我已删除自己的角色。
   *
   * 删除后右键其实打不到任何模型（画面上没有角色），所以这里大概率恒为
   * false；留着它是为了让菜单永远是"当前真实状态"的投影——占位卡、将来的
   * 名册入口都能复用它，不必各自维护一份"已删除"的判断。
   */
  removed: boolean
  /** 能否删除自己的角色（统一角色时不能；已删除时入口不出现） */
  canRemove: boolean
  /** 有角色才能拖（没模型时整个入口置灰） */
  canDrag: boolean
  /** 拖拽模式是否正在进行（决定这个入口是「进入」还是「退出」） */
  dragMode: boolean
  /** 已经挪过位置，才显示「回到原位」 */
  canResetPosition: boolean
  onScale: (scale: number) => void
  onExpression: (index: number) => void
  /** 播放动作组的第 index 条（菜单只给第 1 条） */
  onMotion: (group: string, index: number) => void
  onToggleFaceTracking: () => void
  /** 进「角色设置」（换模型、上传、房间策略都在那一处） */
  onOpenSettings: () => void
  /**
   * 在独立窗口里展示角色。
   *
   * 电脑端开真正的独立窗口（桌面壳的透明置顶窗 / 浏览器弹窗）。手机平板不传
   * ——浏览器弹窗在手机上会被吞成新标签页，入口干脆不出现。
   */
  onOpenWindow?: () => void
  onToggleDrag: () => void
  onResetPosition: () => void
  /**
   * 重新拉一次自己的模型。
   *
   * 用户要的「刷新的开关」：模型加载失败、或者换网络之后一直停在占位卡上，
   * 这里是最短的出口（另一个入口是直接点画面上那张失败卡）。
   */
  onReloadModel: () => void
  onRemove: () => void
  /**
   * 右键的是**别人的**角色。
   *
   * 菜单随之切成「对他」的形态：戳一下，以及**本机**给他调大小与位置。
   * 以前不管点到谁都是「我的角色」——在别人的角色上右键，却看到自己的
   * 模型名和自己的大小滑杆。位置与大小都只写本机偏好：各端看同一个人可以
   * 摆得不一样，也不会影响对方的画面。
   */
  peer?: {
    name: string
    /** 我这台设备上他的显示比例（没调过就是 1） */
    scale: number
    /** 我已经把这个角色挪过位置（决定「回到原位」要不要出现） */
    canReset: boolean
    /** 拖拽模式是否正在进行（入口文案随它切换） */
    dragMode: boolean
    onPoke: () => void
    onScale: (scale: number) => void
    /** 进入/退出拖拽模式（模式是全局的：开着时画面上的角色都能拖） */
    onToggleDrag: () => void
    /** 把这个角色放回默认站位 */
    onReset: () => void
  } | null
}

const MENU_WIDTH = 264
/** 菜单与视口边缘的最小留白 */
const MENU_MARGIN = 8
/**
 * 首帧估算高度：只用来决定「还没量到内容高度」那一刻的落点。
 *
 * 真正定位必须用实测高度——这个菜单展开表情、动作两片按钮后普遍 600+，
 * 拿一个死值（以前是 440）去夹紧，贴底右键时算出来的 top 会偏小，菜单直接
 * 溢出到窗口外面，底部的「角色设置 / 删除角色」永远点不到。
 */
const MENU_HEIGHT_GUESS = 440
/** 「别人的角色」菜单的估算高度：标题 + 大小滑杆 + 位置那一排 + 一个互动动作。 */
const PEER_MENU_HEIGHT_GUESS = 290
/** 内容比视口还高时的兜底最小高度，避免算出一个放不下任何东西的窗口 */
const MENU_MIN_VISIBLE_HEIGHT = 160

interface MenuPlacement {
  left: number
  top: number
  /** 只有内容装不下时才给值（装得下就让它按自然高度撑开，不留空滚动区） */
  maxHeight?: number
}

/**
 * 由「内容自然高度」算落点。
 *
 * - 左右按视口夹紧；
 * - 上下先贴光标，放不下就整体上移，直到底边离视口下沿还有 MENU_MARGIN；
 * - 内容比视口还高 → 高度封顶（视口减去上下留白）贴顶显示，菜单内部滚动。
 *
 * 这样无论内容多高，底边都不会越出视口。
 */
function resolveMenuPlacement(
  x: number,
  y: number,
  contentHeight: number
): MenuPlacement {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const cap = Math.max(MENU_MIN_VISIBLE_HEIGHT, vh - MENU_MARGIN * 2)
  const height = Math.min(contentHeight, cap)
  const left = Math.min(
    Math.max(MENU_MARGIN, x),
    Math.max(MENU_MARGIN, vw - MENU_WIDTH - MENU_MARGIN)
  )
  const top = Math.min(
    Math.max(MENU_MARGIN, y),
    Math.max(MENU_MARGIN, vh - height - MENU_MARGIN)
  )
  return { left, top, maxHeight: contentHeight > cap ? cap : undefined }
}

export function Live2DContextMenu({
  open,
  position,
  onClose,
  container,
  modelLabel,
  expressions,
  motions,
  myScale,
  faceTracking,
  allowFace,
  unified,
  removed,
  canRemove,
  canDrag,
  dragMode,
  canResetPosition,
  onScale,
  onExpression,
  onMotion,
  onToggleFaceTracking,
  onOpenSettings,
  onOpenWindow,
  onToggleDrag,
  onResetPosition,
  onReloadModel,
  onRemove,
  peer = null,
}: Live2DContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  /**
   * 菜单内容的自然高度（不受 max-height 截断）。
   *
   * 记在 state 里而不是 ref：落点要在渲染期算，量完必须重渲染一次才能把
   * 菜单摆正。按「光标坐标」作 key，换位置重开时自然回到估算值。
   */
  const [measured, setMeasured] = useState<{
    key: string
    height: number
  } | null>(null)
  const positionKey = `${position.x}:${position.y}`
  const naturalHeight =
    measured?.key === positionKey
      ? measured.height
      : peer
        ? PEER_MENU_HEIGHT_GUESS
        : MENU_HEIGHT_GUESS

  // 首帧绘制前量一次内容高度：用估算值落点、实际却高出一大截时，用户会看到
  // 菜单先溢出再被拽回来（一帧闪烁）。
  useLayoutEffect(() => {
    if (!open) return
    const el = menuRef.current
    if (!el) return
    // 必须用 scrollHeight：offsetHeight 是被 max-height 截断后的可见高度，
    // 量不出「本来有多高」；scrollHeight 始终是内容高度（含 padding）。
    const height = el.scrollHeight
    if (
      measured?.key === positionKey &&
      Math.abs(measured.height - height) < 2
    ) {
      return
    }
    setMeasured({ key: positionKey, height })
  }, [open, positionKey, measured])

  const placement = useMemo(
    () => resolveMenuPlacement(position.x, position.y, naturalHeight),
    [position.x, position.y, naturalHeight]
  )

  // 关闭时机：点到菜单外面、按 ESC、窗口尺寸/滚动变化（位置会跟内容脱节）。
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    /**
     * 菜单自己内部滚动（内容比视口高时会出现）不算「窗口滚动」：
     * 否则鼠标在菜单上滚一下，菜单当场就被关掉，底部按钮永远点不到。
     * scroll 不冒泡，但捕获阶段照样会从 window 走一遍，所以这里必须挡。
     */
    const onScroll = (event: Event) => {
      if (menuRef.current?.contains(event.target as Node)) return
      onClose()
    }
    // capture：房间里的按钮普遍 stopPropagation，冒泡阶段收不到
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onClose)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, onClose])

  if (!open) return null

  // 「别人的角色」只有大小 + 一个动作，同样按实测高度落点（小窗口里也可能溢出）
  if (peer) {
    return createPortal(
      <div
        ref={menuRef}
        role="menu"
        aria-label={t('角色互动')}
        data-live2d-menu=""
        className="glass-strong zen-scroll pointer-events-auto fixed z-[120] overflow-y-auto rounded-[var(--md-sys-shape-corner)] p-2.5"
        style={{
          left: placement.left,
          top: placement.top,
          width: MENU_WIDTH,
          maxHeight: placement.maxHeight,
          color: 'var(--md-sys-color-on-surface)',
          boxShadow: '0 12px 32px -8px rgba(0, 0, 0, 0.45)',
        }}
      >
        <div className="mb-1.5 flex items-center justify-between">
          <span className="flex min-w-0 items-center gap-1.5 text-xs font-semibold">
            <Sparkles
              size={13}
              className="shrink-0"
              style={{ color: 'var(--md-sys-color-primary)' }}
            />
            <span className="truncate">{peer.name || t('对方的角色')}</span>
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('关闭')}
            className="rounded p-0.5 opacity-60 transition-opacity hover:opacity-100"
          >
            <X size={13} />
          </button>
        </div>

        {/* 大小：只改我这台设备的显示比例，别人看到的他还是原样 */}
        <div className="mb-1 flex items-center justify-between text-[10px] uppercase tracking-wide opacity-55">
          <span>{t('大小')}</span>
          <span className="tabular-nums">{Math.round(peer.scale * 100)}%</span>
        </div>
        <Slider
          min={PEER_SCALE_MIN}
          max={PEER_SCALE_MAX}
          step={0.05}
          value={peer.scale}
          showValue={false}
          onChange={peer.onScale}
          size="sm"
          aria-label={t('对方角色大小')}
        />

        <Divider />

        {/* 位置：和自己的角色走同一套本机偏移。拖拽模式是全球的（开着时画面
            上每个角色都能拖），所以这里只是"进入模式"的另一个入口——用户是
            在别人身上右键的，直接从这里进去最顺手。 */}
        <p className="mb-1 text-[10px] uppercase tracking-wide opacity-55">
          {t('位置')}
        </p>
        <div className="flex items-center gap-1">
          <MenuAction
            onClick={peer.onToggleDrag}
            icon={<Move size={13} />}
            title={t('开启后可直接拖动角色调整位置')}
          >
            {peer.dragMode ? t('退出拖拽模式') : t('拖拽模式')}
          </MenuAction>
          {peer.canReset && (
            <MenuAction
              onClick={peer.onReset}
              icon={<RotateCcw size={13} />}
              title={t('回到默认站位')}
            >
              {t('回到原位')}
            </MenuAction>
          )}
        </div>

        <Divider />

        <MenuAction onClick={peer.onPoke} icon={<Hand size={13} />}>
          {t('戳一下')}
        </MenuAction>
        <p className="mt-1.5 text-[10px] leading-snug opacity-50">
          {t('位置和大小只保存在本机，不会同步给别人')}
        </p>
      </div>,
      container ?? document.body
    )
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={t('角色设置')}
      data-live2d-menu=""
      className="glass-strong zen-scroll pointer-events-auto fixed z-[120] overflow-y-auto rounded-[var(--md-sys-shape-corner)] p-2.5"
      style={{
        left: placement.left,
        top: placement.top,
        width: MENU_WIDTH,
        maxHeight: placement.maxHeight,
        color: 'var(--md-sys-color-on-surface)',
        boxShadow: '0 12px 32px -8px rgba(0, 0, 0, 0.45)',
      }}
    >
      <div className="mb-1.5 flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-xs font-semibold">
          <Sparkles
            size={13}
            style={{ color: 'var(--md-sys-color-primary)' }}
          />
          {t('我的角色')}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('关闭')}
          className="rounded p-0.5 opacity-60 transition-opacity hover:opacity-100"
        >
          <X size={13} />
        </button>
      </div>

      {/* 当前模型只显示名字 + 一个入口：选模型需要清单、上传、删除，属于
          设置面板的活。把"我现在是什么"留在菜单里，是为了改表情/大小时
          知道自己改的是哪个角色。 */}
      <div className="mb-2 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[11px] opacity-70">
          {unified
            ? t('模型由房主统一：{{name}}', {
                name: modelLabel || t('未知模型'),
              })
            : modelLabel || t('还没有选模型')}
        </span>
        {!unified && (
          // 用小的文字按钮而不是 MenuAction：后者是 flex-1 的（底部那一排
          // 平分宽度），放在这一行会把模型名挤成一半。
          <button
            type="button"
            onClick={onOpenSettings}
            className="shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] transition-opacity hover:opacity-80"
            style={{
              background: 'var(--md-sys-color-surface)',
              borderColor: 'var(--md-sys-color-outline-variant)',
            }}
          >
            {t('更换')}
          </button>
        )}
      </div>

      {expressions.length > 0 && (
        <>
          <Divider />
          <p className="mb-1 text-[10px] uppercase tracking-wide opacity-55">
            {t('表情')}
          </p>
          <div className="flex flex-wrap gap-1">
            {expressions.map((item) => (
              <button
                key={item.index}
                type="button"
                onClick={() => onExpression(item.index)}
                disabled={removed && !unified}
                title={t('所有人都会看到')}
                className="max-w-full truncate rounded-md border px-1.5 py-0.5 text-[10px] transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-40"
                style={{
                  background: 'var(--md-sys-color-surface)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                {item.name || t('表情 {{index}}', { index: item.index + 1 })}
              </button>
            ))}
          </div>
        </>
      )}

      {motions.length > 0 && (
        <>
          <Divider />
          <p className="mb-1 text-[10px] uppercase tracking-wide opacity-55">
            {t('动作')}
          </p>
          <div className="flex flex-wrap gap-1">
            {motions.map((item) => (
              <button
                key={item.group}
                type="button"
                onClick={() => onMotion(item.group, 0)}
                disabled={removed && !unified}
                // 组名是 Cubism 里的原始名字，不翻译：翻错了用户反而对不上
                // 模型作者文档里的说法。
                title={t('所有人都会看到')}
                className="max-w-full truncate rounded-md border px-1.5 py-0.5 text-[10px] transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-40"
                style={{
                  background: 'var(--md-sys-color-surface)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                {item.group}
              </button>
            ))}
          </div>
        </>
      )}

      <Divider />

      <div className="mb-1 flex items-center justify-between text-[10px] uppercase tracking-wide opacity-55">
        <span>{t('大小')}</span>
        <span className="tabular-nums">{Math.round(myScale * 100)}%</span>
      </div>
      <Slider
        min={PEER_SCALE_MIN}
        max={PEER_SCALE_MAX}
        step={0.05}
        value={myScale}
        showValue={false}
        onChange={onScale}
        size="sm"
        aria-label={t('模型大小')}
      />
      <p className="mt-1 text-[10px] leading-snug opacity-50">
        {t('大小只影响你的画面')}
      </p>

      <Divider />

      <div className="flex items-center justify-between gap-2 py-0.5">
        <span className="flex min-w-0 flex-col">
          <span className="text-[11px]">{t('摄像头动捕')}</span>
          <span className="truncate text-[10px] opacity-50">
            {faceTracking.busy
              ? t('正在启动…')
              : !allowFace
                ? t('房主已关闭成员动捕')
                : faceTracking.on
                  ? t('画面只在本机处理，不会上传')
                  : t('开启后角色会跟着你的头部转动')}
          </span>
        </span>
        <Switch
          checked={faceTracking.on}
          disabled={!allowFace || faceTracking.busy || (removed && !unified)}
          onChange={onToggleFaceTracking}
          aria-label={t('摄像头动捕')}
        />
      </div>
      {faceTracking.error && (
        <p
          className="mt-1 text-[10px] leading-snug"
          style={{ color: 'var(--md-sys-color-error)' }}
        >
          {faceTracking.error}
        </p>
      )}

      <Divider />

      {/* 重新加载：模型卡在占位卡上时最短的出口。成功后点也无害——它只是
          重新走一遍加载（会先清掉旧实例），不改变房间里的任何状态。 */}
      <div className="mb-1 flex items-center gap-1">
        <MenuAction
          onClick={onReloadModel}
          icon={<RefreshCw size={13} />}
          title={t('卡住或加载失败时，重新拉一次模型')}
        >
          {t('重新加载模型')}
        </MenuAction>
        {/* 独立窗口：与重新加载同排——它也是"换个地方看角色"，不属于调整参数 */}
        {onOpenWindow && (
          <MenuAction
            onClick={onOpenWindow}
            icon={<AppWindow size={13} />}
            title={t('在新窗口打开')}
          >
            {t('在新窗口打开')}
          </MenuAction>
        )}
      </div>

      <Divider />

      {/* 拖拽模式：拖完不会自己退出（用户往往要来回调），所以入口与退出
          分开放——这里只负责「进入」，退出交给拖拽层上的「完成」/ ESC。 */}
      <div className="mb-1 flex items-center gap-1">
        <MenuAction
          onClick={onToggleDrag}
          disabled={!canDrag && !dragMode}
          icon={<Move size={13} />}
          title={t('开启后可直接拖动角色调整位置')}
        >
          {dragMode ? t('退出拖拽模式') : t('拖拽模式')}
        </MenuAction>
        {canResetPosition && (
          <MenuAction
            onClick={onResetPosition}
            icon={<RotateCcw size={13} />}
            title={t('回到默认站位')}
          >
            {t('回到原位')}
          </MenuAction>
        )}
      </div>

      <Divider />

      <div className="flex items-center gap-1">
        <MenuAction onClick={onOpenSettings} icon={<Settings2 size={13} />}>
          {t('角色设置')}
        </MenuAction>
        {/* 只有「删除」一个方向：删除后画面上没有角色，右键也打不到它；
            想再要有角色就从设置里的模型列表重新选一个（选中即恢复）。 */}
        {canRemove && (
          <MenuAction
            onClick={onRemove}
            icon={<Trash2 size={13} />}
            danger
            title={t('删除后房间里所有人（包括你）都看不到你的角色')}
          >
            {t('删除角色')}
          </MenuAction>
        )}
      </div>
      {removed && (
        <p className="mt-1.5 text-[10px] leading-snug opacity-50">
          {t('角色已删除，在角色设置里选一个模型即可恢复')}
        </p>
      )}
    </div>,
    container ?? document.body
  )
}

function Divider() {
  return (
    <div
      className="my-2 h-px w-full"
      style={{
        background: 'var(--md-sys-color-outline-variant)',
        opacity: 0.6,
      }}
    />
  )
}

function MenuAction({
  onClick,
  icon,
  title,
  disabled,
  danger,
  children,
}: {
  onClick: () => void
  icon: React.ReactNode
  title?: string
  disabled?: boolean
  /** 破坏性动作（删除角色）：用错误色，和普通入口区分开 */
  danger?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      disabled={disabled}
      className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 text-[11px] transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-40"
      style={{
        background: 'var(--md-sys-color-surface)',
        borderColor: 'var(--md-sys-color-outline-variant)',
        color: danger ? 'var(--md-sys-color-error)' : undefined,
      }}
    >
      {icon}
      <span className="truncate">{children}</span>
    </button>
  )
}
