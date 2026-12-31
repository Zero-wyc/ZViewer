import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import type { Socket } from 'socket.io-client'
import { t } from '@/i18n'
import { Camera, Loader2, RotateCcw, Sparkles } from 'lucide-react'
import { message } from '@/components/ui/message'
import { cn } from '@/lib/utils'
import {
  getFullscreenElement,
  onFullscreenChange,
} from '@/lib/fullscreen-utils'
import {
  getDesktopCapabilities,
  openDesktopLive2DWindow,
  openLive2DBrowserWindow,
} from '@/lib/desktopWindow'
import { useIsMobile, useIsTouch } from '@/hooks/useMediaQuery'
import { useAuthStore } from '@/store/authStore'
import type { RoomMode } from '@/store/roomStore'
import { loadBuiltinModels, type Live2DModelEntry } from '../core/model-catalog'
import {
  loadModelMeta,
  type ModelExpressionEntry,
  type ModelMotionGroup,
} from '../core/model-meta'
import { resolveModelUrl } from '../core/model-url'
import {
  LIVE2D_UPLOAD_MAX_BYTES,
  deleteLibraryModel,
  importLibraryModel,
  loadLibraryModels,
  uploadLibraryModel,
  type Live2DLibraryEntry,
} from '../core/model-library'
import {
  clearAllDragPrefs,
  clearDragPref,
  legacyDragKey,
  saveDragPref,
} from '../core/drag-prefs'
import { peerScaleOf, setPeerScale } from '../core/peer-scale'
import { getEntry, listEntries, moveDragTo, slotX } from '../core/scene'
import { pickVisiblePeers, resolveEffectiveModel } from '../core/visibility'
import { LIVE2D_MAX_RENDERED, LIVE2D_SCALE_COMMIT_MS } from '../constants'
import {
  emitLive2DAction,
  emitLive2DConfig,
  emitLive2DMotion,
  emitLive2DPoke,
  emitLive2DPolicy,
  useLive2DSync,
} from '../hooks/useLive2DSync'
import { useDragPrefs } from '../hooks/useDragPrefs'
import { useFaceTracker } from '../hooks/useFaceTracker'
import { useLive2DEngine } from '../hooks/useLive2DEngine'
import { useSpeakingSids } from '../hooks/useSpeakingSids'
import { useLive2DPointer } from '../hooks/useLive2DPointer'
import { useLive2DStore } from '../store/live2dStore'
import type { Live2DModelKind, Live2DPolicy } from '../types'
import { Live2DContextMenu } from './Live2DContextMenu'
import { Live2DBadge } from './Live2DBadge'
import { Live2DDragLayer } from './Live2DDragLayer'
import { Live2DFaceMonitor } from './Live2DFaceMonitor'
import { Live2DSettingsModal } from './Live2DSettingsModal'

// 房间悬浮层宿主：挂在 RoomPage 上，切一起听/换片不卸载
// 原生全屏时把同一节点搬进 fullscreenElement，避免重建 canvas 丢 WebGL 上下文
// 引擎生命周期交给 useLive2DEngine；右键命中走 renderer.pick（canvas 不接事件）
// 位置与大小都是本机偏好；拖拽抓取层只在用户主动开启时存在

/** 模型显示名：三处来源结构不同，查不到时退回 id */
function labelOf(
  kind: Live2DModelKind,
  id: string,
  builtins: Live2DModelEntry[],
  libraryModels: Live2DLibraryEntry[]
): string {
  if (!id) return ''
  if (kind === 'builtin') {
    return builtins.find((item) => item.id === id)?.label || id
  }
  if (kind === 'room') {
    return libraryModels.find((item) => item.id === id)?.label || id
  }
  return t('自定义模型地址')
}

/** 没有加载记录时的空状态。常量共享，避免每帧新建对象。 */
const EMPTY_PEER_STATE: PeerLoadState = {}

function subscribeFullscreen(onChange: () => void): () => void {
  return onFullscreenChange(onChange)
}

function isFullscreenNow(): boolean {
  return Boolean(getFullscreenElement())
}

function getFullscreenServerSnapshot(): boolean {
  return false
}

/** 原生全屏状态（含 WebKit 前缀事件）；供入口按钮在全屏时隐藏 */
function useNativeFullscreen(): boolean {
  return useSyncExternalStore(
    subscribeFullscreen,
    isFullscreenNow,
    getFullscreenServerSnapshot
  )
}

/**
 * 加载中与失败共用的占位卡：加载最长 45 秒，统一形状避免状态切换跳动；
 * 失败态自带重试入口，两种状态都可右键（此时 pick 打不中）
 */
function Live2DSlotPlaceholder({
  failureReason,
  onRetry,
  onContextMenu,
}: {
  /** 有值 = 加载失败（带原因）；为空 = 仍在加载 */
  failureReason?: string
  onRetry: () => void
  onContextMenu: (event: React.MouseEvent) => void
}) {
  const failed = Boolean(failureReason)
  return (
    <div
      title={
        failed
          ? t('模型加载失败：{{reason}}\n点一下重新加载，右键可以换一个模型', {
              reason: failureReason,
            })
          : t('角色模型加载中…')
      }
      onClick={failed ? onRetry : undefined}
      onContextMenu={onContextMenu}
      style={{
        pointerEvents: 'auto',
        width: 44,
        height: 64,
        borderRadius: 10,
        cursor: failed ? 'pointer' : 'default',
        // 加载中用虚线框：同样是空位，但「还在等」和「已经坏了」要一眼分开
        border: failed
          ? '1px solid var(--md-sys-color-error)'
          : '1px dashed var(--md-sys-color-outline-variant)',
        background: 'var(--md-sys-color-surface-container)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: 14,
        opacity: failed ? 0.95 : 0.6,
        color: failed
          ? 'var(--md-sys-color-error)'
          : 'var(--md-sys-color-on-surface-variant)',
      }}
    >
      {failed ? (
        <span
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 3,
          }}
        >
          <RotateCcw size={13} />
          <span style={{ fontSize: 9, lineHeight: 1 }}>{t('重试')}</span>
        </span>
      ) : (
        <Loader2 size={14} className="animate-spin" />
      )}
    </div>
  )
}

export interface RoomLive2DHostProps {
  roomId: string
  socket: Socket | null
  isHost: boolean
  /** 房间模式只影响入口停靠侧：一起听左下，一起看/投屏右下 */
  mode?: RoomMode
  /** 独立窗口是只读展示面：不声明模型、不上报指针/动捕、不挂设置与菜单 */
  surface?: 'room' | 'window'
}

/** 成员加载状态存失败原因而非布尔，便于透出引擎原话 */
interface PeerLoadState {
  /** 正在加载（含排队）。模型最长等 45 秒，没有中间态时用户分不清是在等还是坏了 */
  loading?: boolean
  /** 失败原因；有值就说明这次加载已经结束且没成功 */
  failed?: string
}

export function RoomLive2DHost({
  roomId,
  socket,
  isHost,
  mode = 'watch-together',
  surface = 'room',
}: RoomLive2DHostProps) {
  /** 独立窗口页：只读展示面，见 RoomLive2DHostProps#surface */
  const solo = surface === 'window'
  // 原生全屏时隐藏设置/动捕入口，避免圆钮压在视频画面上；角色本身仍保留
  const isNativeFullscreen = useNativeFullscreen()
  const myKind = useLive2DStore((s) => s.myKind)
  const myModelId = useLive2DStore((s) => s.myModelId)
  const myScale = useLive2DStore((s) => s.myScale)
  const removed = useLive2DStore((s) => s.removed)
  const peers = useLive2DStore((s) => s.peers)
  const policy = useLive2DStore((s) => s.policy)
  const setMyModel = useLive2DStore((s) => s.setMyModel)
  const setMyScale = useLive2DStore((s) => s.setMyScale)
  const setRemoved = useLive2DStore((s) => s.setRemoved)
  const voiceLipSync = useLive2DStore((s) => s.voiceLipSync)
  const setVoiceLipSync = useLive2DStore((s) => s.setVoiceLipSync)
  const faceQuality = useLive2DStore((s) => s.faceQuality)
  const setFaceQuality = useLive2DStore((s) => s.setFaceQuality)
  const head3d = useLive2DStore((s) => s.head3d)
  const setHead3d = useLive2DStore((s) => s.setHead3d)
  const eyeTrack = useLive2DStore((s) => s.eyeTrack)
  const setEyeTrack = useLive2DStore((s) => s.setEyeTrack)

  // 生效模型/是否统一/是否已删除由 core/visibility.ts 统一解算
  // 包在 useMemo 里：裸调外部函数会让 React Compiler 放弃保留组件内的 memo
  const eff = useMemo(
    () =>
      resolveEffectiveModel({
        unified: policy.unified,
        unifiedKind: policy.unifiedKind,
        unifiedId: policy.unifiedId,
        myKind,
        myModelId,
        removed,
      }),
    [
      policy.unified,
      policy.unifiedKind,
      policy.unifiedId,
      myKind,
      myModelId,
      removed,
    ]
  )
  const unifiedActive = eff.unified
  const effKind = eff.kind
  const effModelId = eff.modelId
  const removedNow = eff.removed
  // 本机 socket id 只算一次；重连会变，各处分头读取会出现半拍不一致
  const mySid = socket?.id ?? ''
  // 只搬动 DOM 父节点，canvas 不重建，WebGL 上下文得以保留
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [builtins, setBuiltins] = useState<Live2DModelEntry[]>([])
  const [libraryModels, setLibraryModels] = useState<Live2DLibraryEntry[]>([])
  const [canUploadModels, setCanUploadModels] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // 拖动期间的大小草稿；上行与落盘只在停手后做一次，null 表示读 store
  const [scaleDraft, setScaleDraft] = useState<number | null>(null)
  // 成员加载状态带房间号，换房后旧记录不命中；读取时比对而非 effect 清空
  const [peerStates, setPeerStates] = useState<{
    room: string
    map: Record<string, PeerLoadState>
  }>({ room: '', map: {} })

  // 模型名同时供右键菜单与设置页使用，包 useMemo 避免编译器放弃 memo
  const effLabel = useMemo(
    () => labelOf(effKind, effModelId, builtins, libraryModels),
    [effKind, effModelId, builtins, libraryModels]
  )
  const unifiedLabel = useMemo(
    () =>
      labelOf(
        policy.unifiedKind ?? 'builtin',
        policy.unifiedId ?? '',
        builtins,
        libraryModels
      ),
    [policy.unifiedKind, policy.unifiedId, builtins, libraryModels]
  )
  // deletable 由服务端下发，前端不自行推权限
  const removableIds = useMemo(
    () => libraryModels.filter((item) => item.deletable).map((item) => item.id),
    [libraryModels]
  )
  // 拖拽抓取层会挡住区域点击，只在主动开启时存在
  const [dragMode, setDragMode] = useState(false)
  // 菜单容器在打开那一刻决定：全屏时进 fullscreenElement，否则挂 body
  // body 级 fixed 会被 z-index:60 压到控制条与面板之下
  // 在事件回调里读 fullscreenElement，避免 effect 内同步 setState
  const [menu, setMenu] = useState<{
    open: boolean
    x: number
    y: number
    root: HTMLElement | null
    /** 打开那一刻的拖拽偏移，用来决定要不要显示「回到原位」 */
    offsetX: number
    offsetY: number
    /** 右键别人的角色：菜单切成「对他」形态；scale 与 offset 都是本机值 */
    peer: {
      sid: string
      name: string
      scale: number
      offsetX: number
      offsetY: number
    } | null
  }>({
    open: false,
    x: 0,
    y: 0,
    root: null,
    offsetX: 0,
    offsetY: 0,
    peer: null,
  })

  const openMenuAt = useCallback(
    (
      clientX: number,
      clientY: number,
      peer: { sid: string; name: string } | null = null
    ) => {
      const fs = document.fullscreenElement
      // 偏移只在场景里，打开菜单时取一次快照即可
      const entry = mySid ? getEntry(mySid) : undefined
      setMenu({
        open: true,
        x: clientX,
        y: clientY,
        root: fs instanceof HTMLElement ? fs : null,
        offsetX: entry?.targetDragX ?? 0,
        offsetY: entry?.targetDragY ?? 0,
        // 别人的大小从本机偏好起步，否则一动滑杆就跳到上次档位
        peer: peer
          ? {
              ...peer,
              scale: peerScaleOf(peer.name, peer.sid) ?? 1,
              offsetX: getEntry(peer.sid)?.targetDragX ?? 0,
              offsetY: getEntry(peer.sid)?.targetDragY ?? 0,
            }
          : null,
      })
    },
    [mySid]
  )

  // 独立窗口：桌面端真窗口，移动端无入口（弹窗会变成新标签页）
  const isMobileLayout = useIsMobile()
  const isTouchDevice = useIsTouch()
  const canOpenWindow = !solo && !isMobileLayout && !isTouchDevice
  /** 桌面壳是否能在本机开窗（后端判定 + 缓存，普通浏览器一次请求后恒 false） */
  const [desktopWindowAvailable, setDesktopWindowAvailable] = useState(false)
  useEffect(() => {
    if (!canOpenWindow) return undefined
    let alive = true
    void getDesktopCapabilities().then((caps) => {
      if (alive && caps.available) setDesktopWindowAvailable(true)
    })
    return () => {
      alive = false
    }
  }, [canOpenWindow])

  // 渲染器只建一次，用 ref 转发最新 roomId 到回调闭包
  const peerStateSinkRef = useRef<{
    loading: (sid: string, loading: boolean) => void
    failed: (sid: string, reason: string) => void
  }>({ loading: () => {}, failed: () => {} })

  /** 合并成员加载状态并盖上当前房间号，读取时再比对 */
  const patchPeerState = useCallback(
    (sid: string, patch: PeerLoadState) => {
      if (!sid) return
      setPeerStates((prev) => {
        const map = prev.room === roomId ? { ...prev.map } : {}
        map[sid] = { ...map[sid], ...patch }
        return { room: roomId, map }
      })
    },
    [roomId]
  )
  /** 清掉某个成员的加载状态（换了自己的模型、删掉角色之后不该再挂着旧反馈）。 */
  const clearPeerState = useCallback(
    (sid: string) => {
      if (!sid) return
      setPeerStates((prev) => {
        if (prev.room !== roomId || !(sid in prev.map)) return prev
        const map = { ...prev.map }
        delete map[sid]
        return { room: roomId, map }
      })
    },
    [roomId]
  )
  useEffect(() => {
    peerStateSinkRef.current = {
      // 重试时清掉旧失败原因，否则成功也一直挂着错误卡
      loading: (sid, loading) =>
        patchPeerState(
          sid,
          loading ? { loading: true, failed: undefined } : { loading: false }
        ),
      failed: (sid, reason) =>
        patchPeerState(sid, { loading: false, failed: reason }),
    }
  }, [patchPeerState])

  // 引擎生命周期在钩子里，这里只接住加载态与动作回调
  // 回调读本次渲染闭包值，钩子内部用 ref 转发，避免 WebGL 重建
  const {
    setCanvasEl,
    renderer,
    error: engineError,
  } = useLive2DEngine({
    localSid: mySid,
    onLocalMotion: (group, index) =>
      emitLive2DMotion(socket, roomId, group, index),
    onModelError: (sid, reason) => peerStateSinkRef.current.failed(sid, reason),
    onLoadingChange: (sid, loading) =>
      peerStateSinkRef.current.loading(sid, loading),
  })

  /** 重试需同时清占位卡状态与渲染器 60 秒失败缓存 */
  const handleRetryModel = useCallback(
    (sid: string) => {
      if (!sid) return
      clearPeerState(sid)
      renderer?.retry(sid)
    },
    [clearPeerState, renderer]
  )

  // 页面重新可见时自动重试失败角色，避免用户只能刷新
  useEffect(() => {
    if (!renderer) return
    const onVisible = () => {
      if (document.visibilityState === 'visible') renderer.retryFailed()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [renderer])

  // 表情、动作、url 放同一状态，避免换模型时旧清单闪一帧
  const [metaState, setMetaState] = useState<{
    url: string
    expressions: ModelExpressionEntry[]
    motions: ModelMotionGroup[]
  }>({ url: '', expressions: [], motions: [] })

  // 摄像头动捕：启停、监视窗、房主策略联动都在钩子里
  const {
    tracker,
    monitorOpen: faceMonitor,
    setMonitorOpen: setFaceMonitor,
    face,
    toggle: toggleFaceTracking,
    recalibrate: recalibrateFace,
  } = useFaceTracker({
    // 独立窗口只管看：摄像头只归主窗口一个入口，两个窗口同时开等于抢设备
    allowFace: policy.allowFace && !solo,
    quality: faceQuality,
    head3d,
    eyeTrack,
  })

  const role = useAuthStore((s) => s.user?.role)
  const isServerAdmin = role === 'root' || role === 'admin'
  // 房主与管理员永远可见；「能上传模型」不能当豁免（任何登录用户都能传）
  const canShowLayer = isHost || isServerAdmin || policy.showToViewers

  // 隐藏期间只说明原因，不渲染角色；房主与管理员走不到这里
  const hiddenNoticeRef = useRef(false)
  useEffect(() => {
    if (canShowLayer) {
      hiddenNoticeRef.current = false
      return
    }
    if (hiddenNoticeRef.current) return
    hiddenNoticeRef.current = true
    message.info(t('房主已关闭角色显示'))
  }, [canShowLayer])

  // 原生全屏时搬进 top layer
  useEffect(() => {
    const sync = () => {
      const el = hostRef.current
      if (!el) return
      const fs = document.fullscreenElement
      const target = fs instanceof HTMLElement ? fs : document.body
      if (el.parentElement !== target) target.appendChild(el)
      el.style.position = fs ? 'absolute' : 'fixed'
      el.style.zIndex = fs ? '110' : '60'
    }
    sync()
    document.addEventListener('fullscreenchange', sync)
    document.addEventListener('webkitfullscreenchange', sync)
    return () => {
      document.removeEventListener('fullscreenchange', sync)
      document.removeEventListener('webkitfullscreenchange', sync)
    }
  }, [])

  // 内置模型清单
  useEffect(() => {
    let cancelled = false
    void loadBuiltinModels().then((list) => {
      if (!cancelled) setBuiltins(list)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // 刷新用版本号 + effect：上传/删除只加版本号，取数集中在 effect 里
  const [libraryVersion, setLibraryVersion] = useState(0)
  const refreshLibrary = useCallback(() => setLibraryVersion((v) => v + 1), [])
  /** 清单加载失败的原因（空串 = 正常）。与「库里一个模型都没有」是两件事。 */
  const [libraryError, setLibraryError] = useState('')
  /** 清单至少成功取过一次：没有它就没法判断"我的模型是不是被删了" */
  const [libraryLoaded, setLibraryLoaded] = useState(false)

  useEffect(() => {
    let cancelled = false
    void loadLibraryModels().then((list) => {
      if (cancelled) return
      setLibraryModels(list.models)
      setCanUploadModels(list.canManage)
      setLibraryError(list.error)
      if (!list.error) setLibraryLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [libraryVersion])

  const myModelUrl = effModelId
    ? resolveModelUrl({ kind: effKind, modelId: effModelId })
    : ''
  // 换模型期间一律当空，避免拿旧模型的动作名去点新模型
  const metaReady = metaState.url === myModelUrl
  const myExpressions = metaReady
    ? metaState.expressions
    : ([] as ModelExpressionEntry[])
  const myMotions = metaReady ? metaState.motions : ([] as ModelMotionGroup[])

  useEffect(() => {
    if (!myModelUrl) return
    let cancelled = false
    void loadModelMeta(myModelUrl).then((meta) => {
      if (cancelled) return
      setMetaState({
        url: myModelUrl,
        expressions: meta.expressions,
        motions: meta.motions,
      })
    })
    return () => {
      cancelled = true
    }
  }, [myModelUrl])

  // 默认模型用 myModelId 判断：统一角色时生效模型是房间定的
  // removedNow 必须进依赖，否则「删除」会被默认模型 effect 立刻撤销
  useEffect(() => {
    if (removedNow || unifiedActive || myModelId || builtins.length === 0)
      return
    setMyModel('builtin', builtins[0].id)
  }, [removedNow, unifiedActive, myModelId, builtins, setMyModel])

  // 大小是本机偏好：拖动只改渲染器，停手 250ms 才写 store
  const handleScale = useCallback(
    (value: number) => {
      setScaleDraft(value)
      renderer?.setSelfScale(value)
    },
    [renderer]
  )
  useEffect(() => {
    if (scaleDraft === null) return
    const timer = window.setTimeout(() => {
      setMyScale(scaleDraft)
      // 提交后立刻交还给 store：滑杆继续读同一个值，界面上没有跳动
      setScaleDraft(null)
    }, LIVE2D_SCALE_COMMIT_MS)
    return () => window.clearTimeout(timer)
  }, [scaleDraft, setMyScale])

  // 进房/重建引擎时把记忆的大小推给渲染器
  useEffect(() => {
    renderer?.setSelfScale(myScale)
  }, [renderer, myScale])

  // 别人的大小：本机偏好，按显示名记账（下次进房还生效），只影响我的画面
  const handlePeerScale = useCallback(
    (value: number) => {
      const peer = menu.peer
      if (!peer) return
      setPeerScale(peer.name, peer.sid, value)
      // 菜单里的百分比要跟着动：不更新的话滑杆动了但数字停在旧值
      setMenu((prev) =>
        prev.peer ? { ...prev, peer: { ...prev.peer, scale: value } } : prev
      )
    },
    [menu.peer]
  )

  // 声明用「生效模型」：统一角色时名册也要统一
  // 大小已不同步，不进依赖，避免拖动触发全房间广播
  // ack 接住满 12 人、模型被删、标识非法、url 非房主等失败，同一错误只提示一次
  const declareErrorRef = useRef('')
  useEffect(() => {
    if (!socket || !roomId) return
    // 独立窗口不是「我」的那条连接，声明会多出一只同名角色
    if (solo) return
    if (!effModelId) {
      // 只在已删除时撤回声明，避免进房时先消失再出现
      if (removedNow) emitLive2DConfig(socket, roomId, { action: 'clear' })
      return
    }
    emitLive2DConfig(
      socket,
      roomId,
      {
        action: 'set',
        kind: effKind,
        modelId: effModelId,
      },
      (ack) => {
        // 没有回执（断线）不当成失败：那种情况下重连会自己重发一次
        if (!ack || ack.success) {
          declareErrorRef.current = ''
          return
        }
        const text = ack.message || t('角色模型应用失败')
        if (declareErrorRef.current === text) return
        declareErrorRef.current = text
        message.error(text)
      }
    )
  }, [socket, roomId, effKind, effModelId, removedNow, solo])

  const toggleVoiceLipSync = useCallback(() => {
    setVoiceLipSync(!voiceLipSync)
  }, [setVoiceLipSync, voiceLipSync])

  // 监听 window 捕获阶段（宿主 div 不接事件）；命中时阻止冒泡，避免底层菜单弹出
  const closeMenu = useCallback(() => {
    setMenu((prev) => (prev.open ? { ...prev, open: false } : prev))
  }, [])

  /** 独立窗口：桌面壳优先，其次浏览器弹窗；都不通只记日志 */
  const handleOpenWindow = useCallback(async () => {
    if (!roomId) return
    closeMenu()
    // 桌面壳能开窗就用壳的窗口（透明 + 置顶，这才是"桌面挂件"该有的样子）
    if (desktopWindowAvailable && (await openDesktopLive2DWindow(roomId)))
      return
    // 否则退回浏览器弹窗（电脑浏览器里可用；桌面壳里多半会被吞掉）
    if (openLive2DBrowserWindow(roomId)) return
    // 两条路都不通时只记日志，没有窗口就没有地方放提示
    console.warn('[live2d] 独立窗口打开失败：桌面壳窗口与浏览器弹窗都不可用')
  }, [roomId, desktopWindowAvailable, closeMenu])

  // 戳一下只发事件，不本地乐观应用，各端以广播为准
  const handlePoke = useCallback(() => {
    const target = menu.peer?.sid
    if (!target) return
    emitLive2DPoke(socket, roomId, target)
    closeMenu()
  }, [menu.peer, socket, roomId, closeMenu])

  useEffect(() => {
    if (!renderer) return
    const onContextMenu = (event: MouseEvent) => {
      // 详细设置是模态的，此时右键角色没有意义（菜单会被蒙层盖住）
      if (settingsOpen) return
      // 菜单自己内部的右键（比如点在滑块上）不要重新定位
      if ((event.target as Element | null)?.closest?.('[data-live2d-menu]')) {
        return
      }
      const sid = renderer.pick(event.clientX, event.clientY)
      if (!sid) return
      event.preventDefault()
      event.stopPropagation()
      // 别人的角色切到「对他」菜单
      if (sid !== mySid) {
        const peer = peers.find((item) => item.sid === sid)
        openMenuAt(event.clientX, event.clientY, {
          sid,
          name: peer?.name ?? '',
        })
        return
      }
      openMenuAt(event.clientX, event.clientY)
    }
    window.addEventListener('contextmenu', onContextMenu, true)
    return () => window.removeEventListener('contextmenu', onContextMenu, true)
  }, [renderer, settingsOpen, openMenuAt, mySid, peers])

  // 拖拽偏移只在场景里流转（不进 React），这里管开关与松手落盘
  // 位置按人记账，不上行
  const nameOf = useCallback(
    (sid: string) => peers.find((item) => item.sid === sid)?.name ?? '',
    [peers]
  )

  const handleDrag = useCallback(
    (sid: string, x: number, y: number, final: boolean) => {
      // 拖动中不写：每帧一次 localStorage 写太重，而且中间值没有意义
      if (!final || !sid) return
      saveDragPref(
        nameOf(sid),
        sid,
        x,
        y,
        // 清掉旧版按模型记的位置记录，避免「回到原位」后复活
        sid === mySid ? legacyDragKey(effKind, effModelId) : ''
      )
    },
    [nameOf, mySid, effKind, effModelId]
  )

  /** 把某一个角色放回默认站位（我自己的、别人的都走这条）。 */
  const handleResetOne = useCallback(
    (sid: string) => {
      if (!sid) return
      moveDragTo(sid, 0, 0)
      clearDragPref(
        nameOf(sid),
        sid,
        sid === mySid ? legacyDragKey(effKind, effModelId) : ''
      )
    },
    [nameOf, mySid, effKind, effModelId]
  )

  /** 重置所有角色站位，避免只清自己那份看起来像没生效 */
  const handleResetAll = useCallback(() => {
    for (const peer of peers) moveDragTo(peer.sid, 0, 0)
    clearAllDragPrefs()
  }, [peers])

  /**
   * 回到默认站位：清场景偏移 + 清本机记录，两者缺一不可。
   * 角色被拖出画面后右键打不中，这是唯一的找回入口
   */
  const handleResetPosition = useCallback(() => {
    handleResetOne(mySid)
    closeMenu()
  }, [handleResetOne, mySid, closeMenu])

  // 重置别人的角色只动本机偏移，也是他被拖出画面后的找回入口
  const handleResetPeer = useCallback(() => {
    const target = menu.peer?.sid
    if (!target) return
    handleResetOne(target)
    closeMenu()
  }, [menu.peer, handleResetOne, closeMenu])

  // 进房/有人加入后套回本机站位；触发点是成员出现，不是固定延时
  useDragPrefs({
    peers,
    sid: mySid,
    kind: effKind,
    modelId: effModelId,
  })

  const exitDragMode = useCallback(() => setDragMode(false), [])

  const toggleDragMode = useCallback(() => {
    if (dragMode) {
      // 从菜单退出时留着菜单：入口文案会变回「拖拽模式」，这是最直接的反馈
      setDragMode(false)
      return
    }
    // 只要有角色可拖就能进：自己的删掉了，也还能摆别人的
    if (peers.length === 0) return
    setDragMode(true)
    // 菜单会挡住角色，进模式就关掉
    closeMenu()
  }, [dragMode, peers.length, closeMenu])

  // 标签是 DOM，用常驻 rAF 把场景里的拖拽偏移写进 transform，静止时几乎不做事
  const slotRefs = useRef(new Map<string, HTMLDivElement>())

  useEffect(() => {
    let raf = 0
    const last = new Map<string, string>()
    const tick = () => {
      const w = window.innerWidth || 1
      const h = window.innerHeight || 1
      for (const entry of listEntries()) {
        const el = slotRefs.current.get(entry.peer.sid)
        if (!el) continue
        // 用渲染器里的实际偏移，模型贴边被夹住后标签不会飘出屏幕
        const eff = renderer?.dragOf(entry.peer.sid)
        // 偏移与 CSS 的 translate3d 同向（都向下为正），可以直接乘
        const dx = (eff?.x ?? entry.currentDragX) * w
        const dy = (eff?.y ?? entry.currentDragY) * h
        const key = `${dx.toFixed(1)}|${dy.toFixed(1)}`
        if (last.get(entry.peer.sid) === key) continue
        last.set(entry.peer.sid, key)
        el.style.transform = `translateX(-50%) translate3d(${dx}px, ${dy}px, 0)`
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [renderer])

  // 别人删掉我在用的模型时，同步换掉本地选择，避免永远加载不出来
  const handleModelRemoved = useCallback(
    (modelId: string) => {
      if (myKind === 'room' && myModelId === modelId) {
        const wasRemoved = removedNow
        const fallback = builtins[0]?.id ?? ''
        clearPeerState(mySid)
        setMyModel('builtin', fallback)
        // 换模型会清掉「已删除」，用户明确删的角色要恢复删除状态
        if (wasRemoved) setRemoved(true)
        else {
          message.warning(
            fallback
              ? t('你用的模型已被删除，已换成默认模型')
              : t('你用的模型已被删除')
          )
        }
      }
      // 统一角色指向它：服务端已关掉统一并广播了新策略，这里只说清原因
      if (policy.unifiedKind === 'room' && policy.unifiedId === modelId) {
        message.warning(t('房间统一使用的模型已被删除'))
      }
    },
    [
      myKind,
      myModelId,
      removedNow,
      builtins,
      setMyModel,
      setRemoved,
      policy.unifiedKind,
      policy.unifiedId,
      mySid,
      clearPeerState,
    ]
  )

  useLive2DSync({
    socket,
    roomId,
    renderer,
    onModelRemoved: handleModelRemoved,
  })
  useLive2DPointer({
    socket,
    roomId,
    sid: mySid,
    // 独立窗口不上报指针，避免两个窗口抢「我看向哪」
    active: !solo && canShowLayer && Boolean(effModelId),
    tracker,
    // 语音口型是本机偏好，麦克风电平不出本机
    lipSync: voiceLipSync,
  })

  // 本机状态一律走依赖表；回调里以 use 开头的调用会被编译器当成 hook
  const handleSelect = useCallback(
    (kind: Live2DModelKind, modelId: string) => {
      clearPeerState(mySid)
      // 选模型即「我要有角色」，会清掉 removed
      setMyModel(kind, modelId)
    },
    [setMyModel, mySid, clearPeerState]
  )

  /**
   * 删除角色：状态位 removed 不会被默认模型 effect 撤销，也不被统一角色清理；
   * myModelId 保留，点一下即可恢复
   */
  const handleRemove = useCallback(() => {
    // 统一角色期间没有「删掉自己」，UI 与逻辑都挡住
    if (unifiedActive) return
    setRemoved(true)
    // 没有角色了，拖拽模式留着只会让下次选模型时突然冒出一个抓取层
    setDragMode(false)
    closeMenu()
    setSettingsOpen(false)
  }, [unifiedActive, setRemoved, closeMenu])

  // 表情不本地乐观应用，以服务端广播为准
  const handleExpression = useCallback(
    (index: number) => {
      emitLive2DAction(socket, roomId, index)
    },
    [socket, roomId]
  )

  /** 动作只在本机触发，上报交给渲染器的 pollLocalMotion，避免重复上行 */
  const handleMotion = useCallback(
    (group: string, index: number) => {
      renderer?.playLocalMotion(group, index)
    },
    [renderer]
  )

  // 上传只入公共库并返回 id；「传完干什么」由调用方决定
  const doUpload = useCallback(
    async (file: File): Promise<string> => {
      if (uploading) return ''
      if (file.size > LIVE2D_UPLOAD_MAX_BYTES) {
        message.error(
          t('模型包不能超过 {{size}}MB', {
            size: LIVE2D_UPLOAD_MAX_BYTES >> 20,
          })
        )
        return ''
      }
      setUploading(true)
      const result = await uploadLibraryModel(file)
      setUploading(false)
      if (!result.ok) {
        message.error(result.message)
        return ''
      }
      message.success(result.message)
      refreshLibrary()
      return result.model?.id ?? ''
    },
    [uploading, refreshLibrary]
  )

  const handleUpload = useCallback(
    async (file: File) => {
      const modelId = await doUpload(file)
      if (modelId) handleSelect('room', modelId)
    },
    [doUpload, handleSelect]
  )

  // 导入与上传同一套落库逻辑，不碰选择
  const handleImportModel = useCallback(
    async (url: string): Promise<string> => {
      const result = await importLibraryModel(url)
      if (!result.ok) {
        message.error(result.message)
        return ''
      }
      message.success(result.message)
      refreshLibrary()
      return result.model?.id ?? ''
    },
    [refreshLibrary]
  )

  const handleDeleteModel = useCallback(
    async (modelId: string) => {
      const result = await deleteLibraryModel(modelId)
      if (!result.ok) {
        message.error(result.message)
        return
      }
      message.success(result.message)
      refreshLibrary()

      // 统一角色用的正是它：先把统一关掉，否则全房间都会加载失败只剩占位卡
      if (policy.unifiedKind === 'room' && policy.unifiedId === modelId) {
        emitLive2DPolicy(socket, roomId, { unified: false })
      }
      // 我选中的模型被删：退回第一个内置模型，没有则清空
      if (myKind === 'room' && myModelId === modelId) {
        clearPeerState(mySid)
        const fallback = builtins[0]?.id
        // 换模型会清 removed，删角色的场景要手动还回去
        setMyModel('builtin', fallback ?? '')
        if (removed) setRemoved(true)
      }
    },
    [
      refreshLibrary,
      policy,
      myKind,
      myModelId,
      builtins,
      removed,
      setMyModel,
      setRemoved,
      socket,
      roomId,
      mySid,
      clearPeerState,
    ]
  )

  // 策略只发改动的字段，等广播回来再落地，不做乐观更新
  const handlePolicy = useCallback(
    (patch: Partial<Live2DPolicy>) => {
      // 与后端 requireHost 同口径：会话角色必须是房主，否则请求会被拒
      if (!isHost) return
      emitLive2DPolicy(socket, roomId, patch, (ok, text) => {
        if (!ok && text) message.error(text)
      })
    },
    [isHost, socket, roomId]
  )

  /** 房间页上传并设为统一模型，走 handlePolicy 共用回执路径，三个字段一起写 */
  const handleUploadUnified = useCallback(
    async (file: File) => {
      const modelId = await doUpload(file)
      if (!modelId) return
      handlePolicy({ unified: true, unifiedKind: 'room', unifiedId: modelId })
    },
    [doUpload, handlePolicy]
  )

  const openSettings = useCallback(() => {
    // 两条入口都要重算挂载点，否则全屏切换后打开会挂到全屏子树外
    const fs = document.fullscreenElement
    setMenu((prev) => ({
      ...prev,
      open: false,
      root: fs instanceof HTMLElement ? fs : null,
    }))
    setSettingsOpen(true)
  }, [])

  // 自己一定在 visible 里，否则人多时会被挤掉且没有任何提示
  const visible = pickVisiblePeers(
    peers,
    mySid,
    LIVE2D_MAX_RENDERED,
    (p) => p.sid
  )
  const hiddenCount = peers.length - visible.length
  // 说话状态取自场景嘴型数据，只在进出说话时重渲染
  const speakingSids = useSpeakingSids()
  /** 这个成员的加载状态。只认本房间的记录，别的房间留下的一律当作没有。 */
  const stateOf = (sid: string): PeerLoadState => {
    const map = peerStates.room === roomId ? peerStates.map : null
    return (map && map[sid]) || EMPTY_PEER_STATE
  }
  // 拖拽模式：只要画面上有角色就能进（自己的删掉了也能摆别人的）
  const dragActive = canShowLayer && dragMode && visible.length > 0
  // 入口常驻：加载失败、pick 漏判、房主隐藏角色时都需要它
  // 只条件渲染画面，圆钮与设置弹窗始终存在

  return createPortal(
    <div
      ref={hostRef}
      data-live2d-host=""
      style={{
        position: 'fixed',
        inset: 0,
        // 独立窗口里收鼠标事件可让外壳亮出工具条；房间页必须穿透
        pointerEvents: solo ? 'auto' : 'none',
        zIndex: 60,
      }}
    >
      {/* 隐藏时只关画面，canvas 不挂载，无额外显存开销 */}
      {canShowLayer && (
        <div ref={setCanvasEl} style={{ position: 'absolute', inset: 0 }} />
      )}

      {canShowLayer &&
        visible.map((peer, index) => {
          const slotState = stateOf(peer.sid)
          const speaking = speakingSids.has(peer.sid)
          return (
            <div
              key={peer.sid}
              ref={(el) => {
                if (el) slotRefs.current.set(peer.sid, el)
                else slotRefs.current.delete(peer.sid)
              }}
              style={{
                position: 'absolute',
                left: `${slotX(index, visible.length) * 100}%`,
                bottom: 8,
                transform: 'translateX(-50%)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 4,
              }}
            >
              {(slotState.failed || slotState.loading) && (
                <Live2DSlotPlaceholder
                  failureReason={slotState.failed}
                  onRetry={() => handleRetryModel(peer.sid)}
                  onContextMenu={(event) => {
                    // 占位卡自己收右键，模型没画出来时它是唯一入口
                    event.preventDefault()
                    openMenuAt(event.clientX, event.clientY)
                  }}
                />
              )}
              <Live2DBadge
                speaking={speaking}
                style={{
                  maxWidth: 96,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {peer.name}
              </Live2DBadge>
            </div>
          )
        })}

      {!solo && canShowLayer && hiddenCount > 0 && (
        // 一起听时提示抬到播放条之上，避免被盖住
        <Live2DBadge
          className={cn(
            'absolute right-3 max-w-[40vw]',
            mode === 'listen-together'
              ? 'bottom-[108px] max-md:bottom-[calc(84px+env(safe-area-inset-bottom))]'
              : 'bottom-2.5'
          )}
        >
          <span className="truncate">
            {t('另有 {{count}} 个角色未显示', { count: hiddenCount })}
          </span>
        </Live2DBadge>
      )}

      {canShowLayer && engineError && (
        // 引擎失败提示避开右下角竖列；一起听时抬到底部播放条与入口列之上
        <Live2DBadge
          alert
          className={cn(
            'absolute max-w-[50vw]',
            mode === 'listen-together'
              ? 'bottom-[176px] left-4'
              : 'bottom-16 left-3'
          )}
          style={{ pointerEvents: 'auto' }}
          title={t('Live2D 引擎加载失败：{{reason}}', { reason: engineError })}
        >
          {t('Live2D 引擎加载失败')}
        </Live2DBadge>
      )}

      {/* 入口竖列按房间模式分两侧：一起听左下，一起看/投屏右下；向上生长不顶到顶栏 */}
      <div
        className={cn(
          'absolute flex flex-col-reverse gap-3',
          mode === 'listen-together'
            ? // 一起听的底部中央是 65px 高的悬浮播放条（桌面底距 35px、手机
              // 10px + 安全区），从 112px 起才不压住它；手机上播放条几乎
              // 贴边，按钮同步退到 84px + 安全区
              'left-4 bottom-[112px] items-start max-md:bottom-[calc(94px+env(safe-area-inset-bottom))]'
            : 'right-6 bottom-[84px] items-end'
        )}
        style={{
          pointerEvents: 'none',
          zIndex: 20,
          // 独立窗口不放入口（改模型/动捕都在主窗口做），留着只会挡住角色；
          // 全屏同理，退出全屏后入口自动恢复
          display: solo || isNativeFullscreen ? 'none' : undefined,
        }}
      >
        {/* 入口常驻：换/删模型与查看隐藏原因都在这里 */}
        <button
          type="button"
          onClick={openSettings}
          aria-label={t('角色设置')}
          title={t('角色设置')}
          className={cn(
            'glass-card flex h-12 w-12 items-center justify-center rounded-full shadow-lg transition-all duration-200',
            'hover:scale-105 hover:shadow-xl active:scale-95'
          )}
          style={{
            backgroundColor: 'var(--glass-bg)',
            color: 'var(--md-sys-color-on-surface)',
            pointerEvents: 'auto',
          }}
        >
          <Sparkles className="h-5 w-5" />
        </button>

        {/* 动捕监视窗与入口同列，向上生长不顶到顶栏 */}
        {canShowLayer && tracker && (
          <div style={{ pointerEvents: 'auto' }}>
            {faceMonitor ? (
              <Live2DFaceMonitor
                tracker={tracker}
                onRecalibrate={recalibrateFace}
                onClose={() => setFaceMonitor(false)}
              />
            ) : (
              <button
                type="button"
                onClick={() => setFaceMonitor(true)}
                aria-label={t('动捕预览')}
                title={t('动捕预览')}
                className={cn(
                  'glass-card relative flex h-12 w-12 items-center justify-center rounded-full shadow-lg transition-all duration-200',
                  'hover:scale-105 hover:shadow-xl active:scale-95'
                )}
                style={{
                  backgroundColor: 'var(--glass-bg)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              >
                <Camera className="h-5 w-5" />
                {/* 绿点：动捕还在跑，只是预览收起来了 */}
                <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-emerald-400" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* 拖拽抓取层 + 顶部提示条；提示条自己管门禁 */}
      {!solo && dragActive && (
        <Live2DDragLayer
          renderer={renderer}
          sids={visible.map((peer) => peer.sid)}
          container={menu.root}
          onDrag={handleDrag}
          onReset={handleResetAll}
          onExit={exitDragMode}
        />
      )}

      {!solo && (
        <Live2DContextMenu
          open={menu.open}
          position={{ x: menu.x, y: menu.y }}
          onClose={closeMenu}
          container={menu.root}
          onOpenWindow={
            canOpenWindow ? () => void handleOpenWindow() : undefined
          }
          modelLabel={effLabel}
          expressions={myExpressions}
          motions={myMotions}
          removed={removedNow}
          canRemove={!unifiedActive && !removedNow && Boolean(myModelId)}
          onRemove={handleRemove}
          myScale={scaleDraft ?? myScale}
          faceTracking={face}
          allowFace={policy.allowFace}
          unified={unifiedActive}
          canDrag={visible.length > 0}
          dragMode={dragMode}
          canResetPosition={
            Math.abs(menu.offsetX) > 0.005 || Math.abs(menu.offsetY) > 0.005
          }
          onScale={handleScale}
          onExpression={handleExpression}
          onMotion={handleMotion}
          onToggleFaceTracking={toggleFaceTracking}
          onOpenSettings={openSettings}
          onToggleDrag={toggleDragMode}
          onResetPosition={handleResetPosition}
          onReloadModel={() => handleRetryModel(mySid)}
          peer={
            menu.peer
              ? {
                  name: menu.peer.name,
                  scale: menu.peer.scale,
                  canReset:
                    Math.abs(menu.peer.offsetX) > 0.005 ||
                    Math.abs(menu.peer.offsetY) > 0.005,
                  dragMode,
                  onPoke: handlePoke,
                  onScale: handlePeerScale,
                  onToggleDrag: toggleDragMode,
                  onReset: handleResetPeer,
                }
              : null
          }
        />
      )}

      {/* 设置弹窗只在房间页挂载 */}
      {!solo && (
        <Live2DSettingsModal
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          container={menu.root}
          isHost={isHost}
          canUploadModels={canUploadModels}
          builtins={builtins}
          libraryModels={libraryModels}
          removableIds={removableIds}
          expressions={myExpressions}
          motions={myMotions}
          selectedKind={myKind}
          selectedModelId={myModelId}
          removed={removedNow}
          canRemove={!unifiedActive && !removedNow && Boolean(myModelId)}
          myScale={scaleDraft ?? myScale}
          faceTracking={face}
          voiceLipSync={voiceLipSync}
          faceQuality={faceQuality}
          head3d={head3d}
          eyeTrack={eyeTrack}
          policy={policy}
          unifiedLabel={unifiedLabel}
          hiddenByHost={!canShowLayer}
          libraryError={libraryError}
          // 只有清单确实取到过才判断「模型被删」，加载失败时不能误判
          missingModel={
            libraryLoaded &&
            !libraryError &&
            myKind === 'room' &&
            Boolean(myModelId) &&
            !libraryModels.some((item) => item.id === myModelId)
          }
          onReloadLibrary={refreshLibrary}
          uploading={uploading}
          onSelect={handleSelect}
          onScale={handleScale}
          onResetPosition={handleResetPosition}
          onResetAllPositions={handleResetAll}
          onExpression={handleExpression}
          onMotion={handleMotion}
          onToggleFaceTracking={toggleFaceTracking}
          onToggleVoiceLipSync={toggleVoiceLipSync}
          onFaceQuality={setFaceQuality}
          onHead3d={setHead3d}
          onEyeTrack={setEyeTrack}
          onRemove={handleRemove}
          onPolicy={handlePolicy}
          onUpload={handleUpload}
          onUploadUnified={handleUploadUnified}
          onImportModel={handleImportModel}
          onDeleteModel={handleDeleteModel}
        />
      )}
    </div>,
    document.body
  )
}
