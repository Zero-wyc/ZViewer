import { useState } from 'react'
import { Button } from '@/components/ui/Button'
import { ConfirmModal, Modal } from '@/components/ui/Modal'
import { SegmentedToggle } from '@/components/ui/SegmentedToggle'
import { Slider } from '@/components/ui/Slider'
import { Switch } from '@/components/ui/Switch'
import { t } from '@/i18n'
import { cn } from '@/lib/utils'
import type { Live2DModelEntry } from '../core/model-catalog'
import type { ModelExpressionEntry, ModelMotionGroup } from '../core/model-meta'
import {
  libraryModelThumbUrl,
  type Live2DLibraryEntry,
} from '../core/model-library'
import type { Live2DFaceQuality } from '../core/face-tracker'
import { PEER_SCALE_MAX, PEER_SCALE_MIN } from '../core/peer-scale'
import type { Live2DModelKind, Live2DPolicy } from '../types'
import { Live2DModelPicker } from './Live2DModelPicker'
import { ModelThumb } from './ModelThumb'
import { Panel } from './Panel'

// 角色设置唯一入口：我的角色（每人可改，本机生效）与房间设置（房主可改，全员可见）
// 成员只读展示房间规矩，不隐藏
// 两列卡片布局，宽屏平铺、窄屏单列

type Tab = 'me' | 'room'

/** 大小快捷档：2.2 约为视口 92%，模型底部对齐向上生长，脚下被裁切 */
const SCALE_PRESETS = [
  { label: '小', value: 0.7 },
  { label: '标准', value: 1 },
  { label: '半身像', value: 2.2 },
] as const

export interface Live2DSettingsModalProps {
  open: boolean
  onClose: () => void
  /** 挂载容器：原生全屏时传 canvas 容器（在全屏子树内） */
  container?: HTMLElement | null
  /** 会话角色是否房主：房间策略按 socket 会话身份判定，不是房间 owner */
  isHost: boolean
  /** 能否往服务端公共模型库里上传（任何登录用户；游客不行） */
  canUploadModels: boolean
  builtins: Live2DModelEntry[]
  libraryModels: Live2DLibraryEntry[]
  /** 我有权删除的模型 id（服务端下发的 deletable） */
  removableIds: string[]
  expressions: ModelExpressionEntry[]
  /** 当前模型可用的动作组（已排除待机）；右键菜单里也有一份同样的入口 */
  motions: ModelMotionGroup[]
  /** 我自己的模型选择；不用生效模型，避免删除或统一时高亮错 */
  selectedKind: Live2DModelKind
  selectedModelId: string
  /** 我已删除自己的角色 */
  removed: boolean
  /** 能否删除（统一角色时不行；已经删除了就不用再删） */
  canRemove: boolean
  myScale: number
  faceTracking: { on: boolean; busy: boolean; error: string }
  /** 语音口型：说话时用麦克风响度推动嘴型（本机偏好） */
  voiceLipSync: boolean
  /** 动捕精度档位（本机偏好） */
  faceQuality: Live2DFaceQuality
  /** 3D 头部 + 6DOF 视差 */
  head3d: boolean
  /** 眼球跟随 */
  eyeTrack: boolean
  policy: Live2DPolicy
  /** 统一角色当前用的模型显示名（解析不到时给 id） */
  unifiedLabel: string
  /** 房主关闭对观众显示角色；入口保留并说明原因 */
  hiddenByHost: boolean
  /** 模型库清单加载失败的原因（空串 = 正常取到） */
  libraryError: string
  /** 我选的模型已不在服务端库里（被删、重启丢 uploads、包损坏被清理） */
  missingModel: boolean
  /** 重新拉一次模型库清单 */
  onReloadLibrary: () => void
  uploading: boolean
  onSelect: (kind: Live2DModelKind, modelId: string) => void
  onScale: (scale: number) => void
  /** 重置自己的站位；位置不同步，这是角色被拖出画面后唯一的找回入口 */
  onResetPosition: () => void
  /** 重置所有角色站位，含被拖出画面的别人的角色 */
  onResetAllPositions: () => void
  onExpression: (index: number) => void
  onMotion: (group: string, index: number) => void
  onToggleFaceTracking: () => void
  onToggleVoiceLipSync: () => void
  onFaceQuality: (quality: Live2DFaceQuality) => void
  onHead3d: (enabled: boolean) => void
  onEyeTrack: (enabled: boolean) => void
  onRemove: () => void
  onPolicy: (patch: Partial<Live2DPolicy>) => void
  onUpload: (file: File) => void
  /** 在房间页上传并设为统一模型；与个人页共用上传逻辑，落地动作不同 */
  onUploadUnified: (file: File) => void
  /** 导入模型包入库并返回 id（失败为空串），落地动作由调用方决定 */
  onImportModel: (url: string) => Promise<string>
  onDeleteModel: (modelId: string) => void
}

export function Live2DSettingsModal({
  open,
  onClose,
  container,
  isHost,
  canUploadModels,
  builtins,
  libraryModels,
  removableIds,
  expressions,
  motions,
  selectedKind,
  selectedModelId,
  removed,
  canRemove,
  myScale,
  faceTracking,
  voiceLipSync,
  faceQuality,
  head3d,
  eyeTrack,
  policy,
  unifiedLabel,
  hiddenByHost,
  libraryError,
  missingModel,
  onReloadLibrary,
  uploading,
  onSelect,
  onScale,
  onResetPosition,
  onResetAllPositions,
  onExpression,
  onMotion,
  onToggleFaceTracking,
  onToggleVoiceLipSync,
  onFaceQuality,
  onHead3d,
  onEyeTrack,
  onRemove,
  onPolicy,
  onUpload,
  onUploadUnified,
  onImportModel,
  onDeleteModel,
}: Live2DSettingsModalProps) {
  const [tab, setTab] = useState<Tab>('me')
  const [pendingDelete, setPendingDelete] = useState<string>('')

  // 导入后直接生效，与个人页上传保持同一手感
  const importForMe = async (url: string) => {
    const modelId = await onImportModel(url)
    if (!modelId) return false
    onSelect('room', modelId)
    return true
  }
  const importForRoom = async (url: string) => {
    const modelId = await onImportModel(url)
    if (!modelId) return false
    onPolicy({ unified: true, unifiedKind: 'room', unifiedId: modelId })
    return true
  }

  const unified = policy.unified && Boolean(policy.unifiedId)
  const canUseFace = policy.allowFace
  // 开启统一角色必须指定模型：当前统一 → 我选的 → 库里第一个，都没有则禁用
  const fallbackModel: { kind: Live2DModelKind; id: string } | null =
    builtins[0]
      ? { kind: 'builtin', id: builtins[0].id }
      : libraryModels[0]
        ? { kind: 'room', id: libraryModels[0].id }
        : null
  const canUnify = Boolean(policy.unifiedId || selectedModelId || fallbackModel)
  // 只有 kind=room 的模型来自公共库，才可能有缩略图
  const unifiedEntry =
    policy.unifiedKind === 'room'
      ? libraryModels.find((item) => item.id === policy.unifiedId)
      : undefined
  const unifiedThumb =
    unifiedEntry && unifiedEntry.hasThumb
      ? libraryModelThumbUrl(unifiedEntry.id)
      : undefined

  // 删除是收尾动作，放页脚左下角，避免被当成普通开关
  const showRemove = !removed && !unified

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        container={container}
        title={t('角色设置')}
        className={cn(
          'w-full',
          // 两页密度不同，宽度跟着页面走
          tab === 'me' ? 'max-w-4xl' : 'max-w-2xl'
        )}
        footer={
          <>
            {showRemove && (
              <Button
                variant="ghost"
                size="sm"
                className="mr-auto hover:bg-[color-mix(in_srgb,var(--md-sys-color-error)_10%,transparent)]"
                style={{ color: 'var(--md-sys-color-error)' }}
                onClick={onRemove}
                disabled={!canRemove}
                title={t('删除后房间里所有人（包括你）都看不到你的角色')}
              >
                {t('删除角色')}
              </Button>
            )}
            <Button variant="primary" onClick={onClose}>
              {t('完成')}
            </Button>
          </>
        }
      >
        <div className="flex w-full flex-col gap-3">
          <div className="flex items-center gap-3">
            <div className="shrink-0">
              <SegmentedToggle
                options={[
                  { value: 'me', label: t('我的角色') },
                  { value: 'room', label: t('房间设置') },
                ]}
                value={tab}
                onChange={(value) => setTab(value as Tab)}
              />
            </div>
            <span className="hidden min-w-0 flex-1 truncate text-right text-[10px] opacity-55 md:block">
              {tab === 'me'
                ? t('位置和大小只保存在本机，不会同步给别人')
                : isHost
                  ? ''
                  : t('这些设置由房主决定，你只能看')}
            </span>
          </div>

          {tab === 'me' ? (
            <div className="grid gap-3 md:grid-cols-[minmax(0,1.08fr)_minmax(0,1fr)] md:items-start">
              <div className="flex min-w-0 flex-col gap-3">
                {hiddenByHost && (
                  <Note>
                    {t(
                      '房主关闭了角色显示，你现在看不到任何角色；重新打开后你选的模型会立刻出现'
                    )}
                  </Note>
                )}
                {/* 清单失败与库为空分开说：前者重试，后者需上传 */}
                {libraryError && (
                  <Note
                    tone="error"
                    action={
                      <button
                        type="button"
                        onClick={onReloadLibrary}
                        className="shrink-0 text-[11px] font-medium underline-offset-2 hover:underline"
                        style={{ color: 'var(--md-sys-color-primary)' }}
                      >
                        {t('重试')}
                      </button>
                    }
                  >
                    {t('模型库没能加载：{{reason}}', { reason: libraryError })}
                  </Note>
                )}
                {missingModel && (
                  <Note>
                    {t(
                      '你选的模型已经不在服务器上了（可能被删除或服务端重置）。在下面重新选一个即可恢复，重新上传同一个模型包也可以'
                    )}
                  </Note>
                )}

                {unified ? (
                  // 统一角色时把当前模型与不能换的原因放同一块，避免两块空面板
                  <div className="l2d-panel flex items-center gap-3 rounded-[var(--md-sys-shape-corner)] p-3">
                    <ModelThumb
                      label={unifiedLabel}
                      src={unifiedThumb}
                      size={40}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs text-[var(--md-sys-color-on-surface)]">
                        {unifiedLabel || t('未知模型')}
                      </div>
                      <div className="mt-0.5 text-[10px] leading-snug text-[var(--md-sys-color-on-surface-variant)] opacity-60">
                        {t(
                          '房主统一了角色：模型由房主决定，大小、表情和动捕仍然是你自己的'
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    {removed && (
                      <Note>
                        {t(
                          '角色已删除，房间里所有人（包括你）都看不到它。在下面重新选一个模型即可恢复'
                        )}
                      </Note>
                    )}
                    <Live2DModelPicker
                      builtins={builtins}
                      libraryModels={libraryModels}
                      value={{ kind: selectedKind, id: selectedModelId }}
                      onSelect={onSelect}
                      // 与后端一致：kind=url 只开给房主
                      allowUrl={isHost}
                      upload={
                        canUploadModels ? { uploading, onUpload } : undefined
                      }
                      urlImport={
                        canUploadModels ? { onImport: importForMe } : undefined
                      }
                      removableIds={removableIds}
                      onDeleteModel={(modelId) => setPendingDelete(modelId)}
                    />
                  </>
                )}

                {/* 模型包要求收进上传按钮 title */}
                {(expressions.length > 0 || motions.length > 0) && (
                  <Panel title={t('表情与动作')}>
                    {expressions.length > 0 && (
                      <div className="flex items-start gap-2">
                        <p className="w-8 shrink-0 pt-1.5 text-[10px] text-[var(--md-sys-color-on-surface-variant)] opacity-60">
                          {t('表情')}
                        </p>
                        <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                          {expressions.map((item) => (
                            <Chip
                              key={item.index}
                              // 删除角色后动捕无驱动对象，置灰而非可点却无反应
                              disabled={removed && !unified}
                              title={t('所有人都会看到')}
                              onClick={() => onExpression(item.index)}
                            >
                              {item.name ||
                                t('表情 {{index}}', { index: item.index + 1 })}
                            </Chip>
                          ))}
                        </div>
                      </div>
                    )}
                    {motions.length > 0 && (
                      <div className="flex items-start gap-2">
                        <p className="w-8 shrink-0 pt-1.5 text-[10px] text-[var(--md-sys-color-on-surface-variant)] opacity-60">
                          {t('动作')}
                        </p>
                        <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                          {motions.map((item) => (
                            <Chip
                              key={item.group}
                              disabled={removed && !unified}
                              // 组名保留 Cubism 原文，不翻译
                              title={t('所有人都会看到')}
                              onClick={() => onMotion(item.group, 0)}
                            >
                              {item.group}
                            </Chip>
                          ))}
                        </div>
                      </div>
                    )}
                  </Panel>
                )}
              </div>

              <div className="flex min-w-0 flex-col gap-3">
                {/* 大小是本机偏好，不写名册、不上行 */}
                <Panel title={t('外观')}>
                  <div>
                    <Slider
                      min={PEER_SCALE_MIN}
                      max={PEER_SCALE_MAX}
                      step={0.05}
                      value={myScale}
                      onChange={onScale}
                      size="sm"
                      label={t('大小')}
                      valueFormatter={(value) => `${Math.round(value * 100)}%`}
                      aria-label={t('模型大小')}
                    />
                    {/* 快捷档：滑杆难精确停在半身像档位 */}
                    <div className="mt-1 flex items-center gap-1.5">
                      {SCALE_PRESETS.map((preset) => (
                        <Chip
                          key={preset.value}
                          active={Math.abs(myScale - preset.value) < 0.03}
                          onClick={() => onScale(preset.value)}
                        >
                          {t(preset.label)}
                        </Chip>
                      ))}
                    </div>
                  </div>

                  {/* 位置为本机偏好，需提供「放回去」出口 */}
                  <div className="flex items-center gap-2 border-t border-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] pt-2.5">
                    <span className="min-w-0 flex-1 text-xs text-[var(--md-sys-color-on-surface)]">
                      {t('位置')}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      disableAnimation
                      onClick={onResetPosition}
                      title={t('重置模型位置')}
                    >
                      {t('重置')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disableAnimation
                      onClick={onResetAllPositions}
                      title={t('所有角色回到默认站位')}
                    >
                      {t('全部重置')}
                    </Button>
                  </div>
                </Panel>

                <Panel title={t('动捕与口型')}>
                  <Row
                    label={t('摄像头动捕')}
                    hint={
                      faceTracking.error
                        ? faceTracking.error
                        : !canUseFace
                          ? t('房主已关闭成员动捕')
                          : removed && !unified
                            ? t('重新选一个模型之后动捕才有作用')
                            : faceTracking.on
                              ? t('画面只在本机处理，不会上传')
                              : t('开启后角色会跟着你的头部转动')
                    }
                  >
                    <Switch
                      checked={faceTracking.on}
                      // 删除角色后没有可驱动对象，动捕开关置灰
                      disabled={
                        !canUseFace ||
                        (removed && !unified) ||
                        faceTracking.busy
                      }
                      onChange={onToggleFaceTracking}
                      aria-label={t('摄像头动捕')}
                    />
                  </Row>

                  {/* 动捕精度三档：帧率与分辨率需匹配 */}
                  <div>
                    <SegmentedToggle
                      options={[
                        { value: 'smooth', label: t('流畅') },
                        { value: 'standard', label: t('标准') },
                        { value: 'precise', label: t('高精度') },
                      ]}
                      value={faceQuality}
                      onChange={(value) =>
                        onFaceQuality(value as Live2DFaceQuality)
                      }
                      disabled={!canUseFace || (removed && !unified)}
                    />
                    <p className="mt-1.5 text-[10px] leading-snug opacity-45">
                      {faceQuality === 'precise'
                        ? t('30fps / 640×480：跟手最好，核显笔记本可能掉帧')
                        : faceQuality === 'smooth'
                          ? t('10fps / 320×240：省电优先，快速转头会有点滞后')
                          : t('15fps / 480×360：精度与占用均衡')}
                      {!faceTracking.on && t('，下次开启动捕时生效')}
                    </p>
                  </div>

                  {/* 这两个开关只在对应精度档下有意义 */}
                  <div className="flex flex-col gap-2.5 border-t border-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] pt-2.5">
                    <Row
                      label={t('3D 头部（6DOF）')}
                      hint={t('三轴旋转 + 前后左右视差；关掉退回 2D 近似')}
                    >
                      <Switch
                        checked={head3d}
                        disabled={removed && !unified}
                        onChange={(event) => onHead3d(event.target.checked)}
                        aria-label={t('3D 头部（6DOF）')}
                      />
                    </Row>
                    <Row
                      label={t('眼球跟随')}
                      hint={t('瞳孔跟着你转；有的模型眼球位移很夸张，可以关掉')}
                    >
                      <Switch
                        checked={eyeTrack}
                        disabled={removed && !unified}
                        onChange={(event) => onEyeTrack(event.target.checked)}
                        aria-label={t('眼球跟随')}
                      />
                    </Row>
                  </div>

                  {/* 语音口型读本机麦克风电平，不做成房间策略 */}
                  <div className="border-t border-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] pt-2.5">
                    <Row
                      label={t('语音口型')}
                      hint={
                        removed && !unified
                          ? t('重新选一个模型之后口型才有作用')
                          : faceTracking.on
                            ? t('动捕开着时以动捕为准')
                            : t('加入语音后说话会动嘴，不需要摄像头')
                      }
                    >
                      <Switch
                        checked={voiceLipSync}
                        // 同动捕开关：删除角色后无可驱动对象
                        disabled={removed && !unified}
                        onChange={onToggleVoiceLipSync}
                        aria-label={t('语音口型')}
                      />
                    </Row>
                  </div>
                </Panel>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <Panel title={t('权限')}>
                <Row
                  label={t('对观众显示角色')}
                  hint={t('关闭后观众看不到任何角色，你自己仍然看得到')}
                >
                  <Switch
                    checked={policy.showToViewers}
                    disabled={!isHost}
                    onChange={(event) =>
                      onPolicy({ showToViewers: event.target.checked })
                    }
                    aria-label={t('对观众显示角色')}
                  />
                </Row>
                <div className="border-t border-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] pt-2.5">
                  <Row
                    label={t('允许成员开启摄像头动捕')}
                    hint={t('关闭后成员的动捕开关会被禁用')}
                  >
                    <Switch
                      checked={policy.allowFace}
                      disabled={!isHost}
                      onChange={(event) =>
                        onPolicy({ allowFace: event.target.checked })
                      }
                      aria-label={t('允许成员开启摄像头动捕')}
                    />
                  </Row>
                </div>
              </Panel>

              {/* 开关在标题右侧，选择器放到下方跨两列，开启才出现 */}
              <Panel
                title={t('统一角色')}
                action={
                  <Switch
                    checked={policy.unified}
                    disabled={!isHost || !canUnify}
                    onChange={(event) => {
                      // 开启统一需指定模型：当前统一 → 我自己的选择，不用生效模型
                      const next = event.target.checked
                      if (!next) {
                        onPolicy({ unified: false })
                        return
                      }
                      const kind =
                        policy.unifiedKind ??
                        (selectedModelId
                          ? selectedKind
                          : (fallbackModel?.kind ?? 'builtin'))
                      const id =
                        policy.unifiedId ?? selectedModelId ?? fallbackModel?.id
                      if (!id) return
                      onPolicy({
                        unified: true,
                        unifiedKind: kind,
                        unifiedId: id,
                      })
                    }}
                    aria-label={t('统一角色')}
                  />
                }
              >
                {unified ? (
                  <div className="flex min-w-0 items-center gap-2">
                    <ModelThumb
                      label={unifiedLabel}
                      src={unifiedThumb}
                      size={36}
                    />
                    <span className="min-w-0 flex-1 truncate text-xs text-[var(--md-sys-color-on-surface)]">
                      {unifiedLabel || t('未知模型')}
                    </span>
                  </div>
                ) : (
                  <p className="text-[11px] leading-relaxed opacity-50">
                    {canUnify
                      ? t('全房间都显示同一个模型，成员不能再自己换')
                      : t('房间里还没有模型，先上传一个')}
                  </p>
                )}
              </Panel>

              {policy.unified && (
                <div className="md:col-span-2">
                  <Live2DModelPicker
                    title={t('统一使用的模型')}
                    builtins={builtins}
                    libraryModels={libraryModels}
                    value={{
                      kind: policy.unifiedKind ?? 'builtin',
                      id: policy.unifiedId ?? '',
                    }}
                    onSelect={(kind, modelId) =>
                      onPolicy({
                        unified: true,
                        unifiedKind: kind,
                        unifiedId: modelId,
                      })
                    }
                    allowUrl={isHost}
                    disabled={!isHost}
                    // 统一期间选择器不渲染，上传只能在这里做并直接设为统一
                    upload={
                      canUploadModels && isHost
                        ? { uploading, onUpload: onUploadUnified }
                        : undefined
                    }
                    urlImport={
                      canUploadModels && isHost
                        ? { onImport: importForRoom }
                        : undefined
                    }
                    removableIds={isHost ? removableIds : undefined}
                    onDeleteModel={
                      isHost
                        ? (modelId) => setPendingDelete(modelId)
                        : undefined
                    }
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </Modal>

      <ConfirmModal
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete('')}
        container={container}
        onCancel={() => setPendingDelete('')}
        title={t('删除该模型')}
        okText={t('删除')}
        cancelText={t('取消')}
        onOk={() => {
          const id = pendingDelete
          setPendingDelete('')
          if (id) onDeleteModel(id)
        }}
      >
        <p className="text-sm leading-relaxed opacity-70">
          {t('删除后正在使用它的人会退回默认角色，且无法恢复')}
        </p>
      </ConfirmModal>
    </>
  )
}

/** 一行设置：左边标题(+ 一句说明)，右边控件。 */
function Row({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs leading-tight text-[var(--md-sys-color-on-surface)]">
          {label}
        </div>
        {hint && (
          <div className="mt-0.5 text-[10px] leading-snug text-[var(--md-sys-color-on-surface-variant)] opacity-60">
            {hint}
          </div>
        )}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

/** 表情/动作/大小预设共用的胶囊按钮：同一张面板里不出现两套 chip。 */
function Chip({
  children,
  onClick,
  active = false,
  disabled = false,
  title,
}: {
  children: React.ReactNode
  onClick: () => void
  active?: boolean
  disabled?: boolean
  title?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-pressed={active}
      className="h-7 max-w-full truncate rounded-lg px-2.5 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-40"
      style={{
        background: active
          ? 'color-mix(in srgb, var(--md-sys-color-primary) 16%, transparent)'
          : 'color-mix(in srgb, var(--md-sys-color-on-surface) 7%, transparent)',
        color: active
          ? 'var(--md-sys-color-primary)'
          : 'var(--md-sys-color-on-surface)',
      }}
    >
      {children}
    </button>
  )
}

function Note({
  children,
  action,
  tone = 'info',
}: {
  children: React.ReactNode
  /** 右侧动作用 div，按钮不会被 p 强制闭合 */
  action?: React.ReactNode
  tone?: 'info' | 'error'
}) {
  return (
    <div
      className="flex items-start gap-2 rounded-[var(--md-sys-shape-corner)] px-3 py-2 text-[11px] leading-relaxed"
      style={{
        background:
          tone === 'error'
            ? 'color-mix(in srgb, var(--md-sys-color-error) 10%, transparent)'
            : 'color-mix(in srgb, var(--md-sys-color-on-surface) 5%, transparent)',
        color:
          tone === 'error'
            ? 'var(--md-sys-color-error)'
            : 'var(--md-sys-color-on-surface-variant)',
      }}
    >
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  )
}
