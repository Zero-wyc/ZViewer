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

// 角色右键快捷菜单：表情、大小、动捕、拖拽；模型选择走「角色设置」
// portal 到 body、fixed 定位，按实测内容高度夹紧视口
// z-[150] 属「弹出菜单」统一层级：高于评论面板 130，低于通知 300 / 模态 999；
// 全屏时宿主抬到 110，右键菜单仍在其上

export interface Live2DContextMenuProps {
  open: boolean
  /** 光标位置（视口坐标） */
  position: { x: number; y: number }
  onClose: () => void
  /** 挂载容器，原生全屏时需指向全屏子树 */
  container?: HTMLElement | null
  /** 当前生效模型的显示名（统一角色时是房间定的那个） */
  modelLabel: string
  expressions: ModelExpressionEntry[]
  /** 可用动作组（已排除待机）；来自 model3.json，加载中也可点，失败由引擎静默处理 */
  motions: ModelMotionGroup[]
  myScale: number
  faceTracking: { on: boolean; busy: boolean; error: string }
  /** 房主是否允许成员开动捕 */
  allowFace: boolean
  /** 房主已统一角色：模型换不了，这里只说明一句 */
  unified: boolean
  /** 我已删除自己的角色；此时右键打不到模型，此标志供占位卡与名册入口复用 */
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
  /** 独立窗口入口；移动端不传（浏览器弹窗会被吞成新标签页） */
  onOpenWindow?: () => void
  onToggleDrag: () => void
  onResetPosition: () => void
  /** 重新加载自己的模型，用于加载失败或换网络后卡在占位卡 */
  onReloadModel: () => void
  onRemove: () => void
  /** 右键别人的角色：戳一下 + 本机调整其大小与位置，不影响对方画面 */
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
/** 首帧估算高度；定位须用实测高度，否则贴底右键时菜单会溢出视口 */
const MENU_HEIGHT_GUESS = 440
/** 别人角色菜单的估算高度 */
const PEER_MENU_HEIGHT_GUESS = 290
/** 内容高于视口时的最小可见高度 */
const MENU_MIN_VISIBLE_HEIGHT = 160

interface MenuPlacement {
  left: number
  top: number
  /** 仅内容装不下时给出 maxHeight */
  maxHeight?: number
}

/**
 * 按内容自然高度算落点：左右按视口夹紧，上下先贴光标再上移到底边距 MENU_MARGIN，
 * 内容高于视口时封顶贴顶并内部滚动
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
  /** 内容自然高度（不受 max-height 截断）；存 state 以便量完重渲染 */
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

  // 首帧绘制前量高度，避免菜单先溢出再被拽回
  useLayoutEffect(() => {
    if (!open) return
    const el = menuRef.current
    if (!el) return
    // 用 scrollHeight：offsetHeight 是截断后的可见高度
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

  // 关闭时机：点到菜单外面、按 ESC、窗口尺寸/滚动变化（位置会跟内容脱节）
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    /** 菜单内部滚动不算窗口滚动：scroll 捕获阶段也会经过 window，需挡掉 */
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
        className="glass-strong zen-scroll pointer-events-auto fixed z-[150] overflow-y-auto rounded-[var(--md-sys-shape-corner)] p-2.5"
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

        {/* 大小只改本机显示比例 */}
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

        {/* 位置走本机偏移；拖拽模式下可在这里进入 */}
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
      className="glass-strong zen-scroll pointer-events-auto fixed z-[150] overflow-y-auto rounded-[var(--md-sys-shape-corner)] p-2.5"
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

      {/* 当前模型只显示名字，选模型去设置面板 */}
      <div className="mb-2 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[11px] opacity-70">
          {unified
            ? t('模型由房主统一：{{name}}', {
                name: modelLabel || t('未知模型'),
              })
            : modelLabel || t('还没有选模型')}
        </span>
        {!unified && (
          // 用文字按钮而非 MenuAction：后者 flex-1 会挤窄模型名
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
                // 组名保留 Cubism 原文，不翻译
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

      {/* 重新加载：卡在占位卡时的最短出口 */}
      <div className="mb-1 flex items-center gap-1">
        <MenuAction
          onClick={onReloadModel}
          icon={<RefreshCw size={13} />}
          title={t('卡住或加载失败时，重新拉一次模型')}
        >
          {t('重新加载模型')}
        </MenuAction>
        {/* 独立窗口与重新加载同排 */}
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

      {/* 拖拽模式入口只负责进入，退出交给拖拽层 */}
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
        {/* 删除后需从设置里的模型列表重新选回 */}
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
