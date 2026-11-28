import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Socket } from 'socket.io-client'
import { t } from '@/i18n'
import { Camera, Loader2, RotateCcw, Sparkles } from 'lucide-react'
import { message } from '@/components/ui/message'
import { cn } from '@/lib/utils'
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

// 房间悬浮层的宿主。
//
// 这几件事必须由它（或它调用的钩子）负责，缺一个都会出问题：
//   1. **挂载层级**：挂在 RoomPage（而不是 RoomLayout）上，切一起听/换片都不会卸载；
//   2. **节点搬移**：原生全屏是 top layer，body 级 fixed 会被完全遮住，必须把
//      同一个节点 appendChild 到 fullscreenElement 里（换 portal 目标会重建
//      canvas，WebGL 上下文与纹理全部要重来）；
//   3. **引擎生命周期**：卸载就销毁 Application，把 WebGL 上下文还回去
//      （→ hooks/useLive2DEngine）；
//   4. **入口**：右键角色呼出快捷菜单（表情/动作/大小/动捕/拖拽/删除），换模型与
//      房间设置统一走「角色设置」弹窗；右下角另有一个常驻圆钮直通后者
//      （右键依赖包围盒命中，模型加载失败 / 命中漏判时它是唯一退路）；
//   5. **拖拽模式**：菜单里开启后可把自己的角色拖到任意位置。位置与大小都是
//      **本机偏好**（不同步给任何人），所以可以把角色拖到完全看不见的地方；
//      找回来的路是「角色设置 → 重置模型位置」（右下角常驻入口）与拖拽模式里
//      的「回到原位」。它会给角色套一层透明抓取层，所以只在用户主动开启时存在。
//
// 与画面无关的三块副作用已拆出去（动捕启停 → useFaceTracker、站位记忆 →
// useDragPref）：这个文件只留"房间页里要怎么摆、点了算什么"。
//
// canvas 是 `pointer-events: none` 的，否则房间的拖拽、双击全屏、视频控件全被
// 吃掉；所以「右键落在哪个角色上」只能由渲染器的包围盒判定（renderer.pick）。

/**
 * 模型的显示名。
 *
 * 三个来源的名字不在同一个结构里（内置清单、服务端库、自定义地址），而界面
 * 上只需要一句"我现在用的是哪个"。查不到时退回 id：宁可显示一串标识，也别
 * 显示空白让人以为没选模型。
 */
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

/**
 * 模型还没出现在画面上时的占位卡。
 *
 * 加载中与加载失败**共用同一个形状**：以前只有失败才画卡，加载期间（最长
 * 45 秒）画面上只有名字，用户分不清是在等还是坏了。同形状也意味着状态切换
 * 时不会跳一下（原来是「什么都没有 → 突然一张卡」）。
 *
 * 失败态**必须自己带一个重试入口**：以前只画名字首字母，用户看到的就是一个
 * 写着"r"的白方块，完全不知道发生了什么，也不知道点一下就能再试——只能去
 * 重新上传模型（反馈原话："刷新后模型就不见了，点什么都没有，必须重新上传"）。
 *
 * 两种状态都可以右键：这时候模型没画出来，`renderer.pick` 打不中，这张卡
 * 是唯一能打开菜单的地方。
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
  /**
   * 房间模式。只影响入口按钮停在哪一侧：一起听在左下角（右侧被工具坞和
   * 播放条占满），一起看 / 投屏在右下角。缺省按「一起看」处理，探针页与
   * 未来的单测不必都补这个字段。
   */
  mode?: RoomMode
  /**
   * 渲染面：房间页，还是独立窗口页（/room/:id/live2d-window）。
   *
   * 独立窗口是**只读展示面**：不声明自己的模型（否则会在名册里多出一个
   * 同名的第二只角色）、不上报指针/动捕（那是主窗口的活，两个窗口抢着写
   * 会让角色的头在两个光标之间乱跳），也不挂设置弹窗、入口竖列和右键菜单
   * ——窗口里的操作交给主窗口与外壳工具条。
   */
  surface?: 'room' | 'window'
}

/**
 * 单个成员模型的加载状态。
 *
 * 存**原因**而不是只存 sid：占位卡上那句「可能被跨域限制」对 4K 素材、moc3
 * 版本、404 一视同仁，用户根本无从下手，至少要把引擎给的原话透出来。
 */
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

  // 房主统一角色时，显示的模型不再是「我选的」而是房间定的；我自己的选择
  // 仍然留在 store 里，关掉统一角色就自动回来。
  //
  // 解算逻辑在 core/visibility.ts：这三个量（生效模型 / 是否统一 / 是否已删除）
  // 会被 effect 依赖表和 UI 同时用到，散着写必然出现「面板说删了、实际上
  // 还在发声明」这类不一致。
  //
  // 必须包在 useMemo 里，**不能裸调**：React Compiler 遇到组件体里对未知
  // 外部函数的直接调用会推导出"可能修改任何值"，进而放弃保留所有 useCallback，
  // 整个文件报一片 react-hooks/preserve-manual-memoization。useMemo 把"这是
  // 纯计算"这件事显式告诉编译器，问题就消失了。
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
  // 本机 socket id。所有「是不是我」的判定都看它，而它在重连时会变——所以
  // 只算一次、放在最上面，别在各处各读一遍 `socket?.id`（那会在重连瞬间出现
  // 「有的地方认我是我、有的地方不认」的半拍不一致）。
  const mySid = socket?.id ?? ''
  // 宿主的 DOM 由 React 自己渲染（portal 到 body），我们只在 effect 里
  // 搬动它的父节点。这样 canvas 永远在同一个 div 里：全屏时是「移动」而不是
  // 「重建」，WebGL 上下文与纹理解码结果都保得住。
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [builtins, setBuiltins] = useState<Live2DModelEntry[]>([])
  const [libraryModels, setLibraryModels] = useState<Live2DLibraryEntry[]>([])
  const [canUploadModels, setCanUploadModels] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // 拖动滑杆期间的大小。滑杆要跟手，但「上行 + 落盘」只在停手后做一次：
  // 以前 `myScale` 直接躺在声明 effect 的依赖表里，拖动一次会经过二三十个值，
  // 每个值都触发 live2d-config → 服务端把本人标成「新成员」→ 全房间广播一整行
  // add + 给本人回一份全量快照，外加每个值写一次 localStorage。
  // null = 没有待提交的值，滑杆直接读 store。
  const [scaleDraft, setScaleDraft] = useState<number | null>(null)
  // 每个成员模型的加载状态（加载中 / 失败原因）。**带房间号**：sid 是连接级的，
  // 换房后旧记录不该再命中新房间里的同号 sid，否则一进房先闪一张
  // 「加载中 / 加载失败」卡。用「读的时候比对房间号」而不是 effect 里清空——
  // effect 里同步 setState 属于 set-state-in-effect，而且清理总比首帧晚一拍。
  const [peerStates, setPeerStates] = useState<{
    room: string
    map: Record<string, PeerLoadState>
  }>({ room: '', map: {} })

  // 模型名同时用在右键菜单（「当前模型」）和设置页（统一角色的只读展示），
  // 算一次就够。必须包 useMemo：组件体里裸调外部函数会让 React Compiler
  // 放弃保留整个组件的 memo（详见 eff 那段注释）。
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
  // 有权删的模型：设置页在「管理」态下给这些条目加删除按钮。服务端已经算好
  // deletable（本人上传的 / 管理员看到的全部），前端不再自己推权限。
  const removableIds = useMemo(
    () => libraryModels.filter((item) => item.deletable).map((item) => item.id),
    [libraryModels]
  )
  // 拖拽模式：只有用户从菜单里主动开启时才存在。它会给自己的角色套一层
  // 透明的抓取层（挡住那块区域的其它点击），所以绝不能常驻。
  const [dragMode, setDragMode] = useState(false)
  // root 是这条菜单的挂载容器，**在打开的那一刻**决定：
  //   - 原生全屏时只有 fullscreenElement 子树会被渲染，必须挂进去；
  //   - 非全屏时挂 body——宿主的 fixed 容器带 z-index:60，会把子节点的层级
  //     整体压到 60 这一层，菜单（哪怕 z-[120]）也会被视频控制条（80）、
  //     一起听面板（100）盖住，而角色恰好站在画面底部。
  // 在事件回调里读 fullscreenElement 而不是存 state：不需要监听全屏切换，
  // 也不会在 effect 里同步 setState。
  const [menu, setMenu] = useState<{
    open: boolean
    x: number
    y: number
    root: HTMLElement | null
    /** 打开那一刻的拖拽偏移，用来决定要不要显示「回到原位」 */
    offsetX: number
    offsetY: number
    /**
     * 右键命中的是**别人的**角色时记下它：菜单切成「对他」的形态。
     * 为空 = 右键在空白处或自己身上，菜单是「我的角色」。
     *
     * scale 是**本机**给他设的大小（没调过就是 1），不是名册值；
     * offset 同理，是我把他挪到了哪儿（只决定「回到原位」要不要出现）。
     */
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
      // 偏移只在场景里（拖动时不进 React），所以打开菜单时读一次：
      // 菜单是低频交互，取快照足够，也能避免每次拖动都让宿主重渲染。
      const entry = mySid ? getEntry(mySid) : undefined
      setMenu({
        open: true,
        x: clientX,
        y: clientY,
        root: fs instanceof HTMLElement ? fs : null,
        offsetX: entry?.targetDragX ?? 0,
        offsetY: entry?.targetDragY ?? 0,
        // 别人的大小/位置读本机偏好：菜单里的滑杆必须从「我现在看到的比例」
        // 起步，否则一动滑杆就会跳到我上次设的档位。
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

  // ---- 独立窗口 ----
  //
  // 与评论独立窗口同一套分流：电脑端开真正的独立窗口（桌面壳的透明置顶窗，
  // 或浏览器弹窗），手机平板不给入口——手机上的浏览器弹窗会被吞成新标签页，
  // 而角色的位置本来就是按视口摆的，换窗口没有意义。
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

  // 加载状态的两个写入口。渲染器只创建一次（依赖 canvasEl），拿不到最新的
  // roomId，所以走 ref 转发到最新一次渲染的闭包——和 motionSinkRef 同一套办法。
  const peerStateSinkRef = useRef<{
    loading: (sid: string, loading: boolean) => void
    failed: (sid: string, reason: string) => void
  }>({ loading: () => {}, failed: () => {} })

  /**
   * 合并某个成员的加载状态。
   *
   * 写的时候把当前房间盖上去：换房后第一次写就会丢掉上一个房间的记录；读的
   * 时候再比对房间号（见 `stateOf`），两头一起保证「看不到别的房间的状态」。
   */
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
      // 重新开始加载 = 上一次失败正在重试，旧原因必须清掉，否则新的这次
      // 就算成功了，那张错误卡也会一直挂着。
      loading: (sid, loading) =>
        patchPeerState(
          sid,
          loading ? { loading: true, failed: undefined } : { loading: false }
        ),
      failed: (sid, reason) =>
        patchPeerState(sid, { loading: false, failed: reason }),
    }
  }, [patchPeerState])

  // ---- 引擎与渲染器 ----
  //
  // 生命周期（加载 Core → 建 Application → 跟随尺寸 → 跟随 socket id）全部在
  // 钩子里，这里只从三个回调里"接住"状态：加载态进占位卡，动作变化上行广播。
  //
  // 回调里读的都是本次渲染的闭包值（socket/roomId），钩子内部用 ref 转发，
  // 所以这些内联箭头不会导致 WebGL 上下文重建。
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

  /**
   * 重新拉一次某个成员的角色。
   *
   * 两件事缺一不可：清占位卡状态（否则错误卡会一直挂到下一次加载回调）与
   * 清渲染器的失败缓存（它在 60 秒内会直接拒绝同一个地址，用户点了没反应）。
   */
  const handleRetryModel = useCallback(
    (sid: string) => {
      if (!sid) return
      clearPeerState(sid)
      renderer?.retry(sid)
    },
    [clearPeerState, renderer]
  )

  // 页面重新可见时，把之前失败过的角色再试一次。
  //
  // 手机切后台回来、笔记本合盖唤醒、地铁里断网又恢复——网络已经好了，但
  // 渲染器里的失败记录还压着 60 秒（而且房间不重连就没人再调 sync），
  // 用户只能刷新页面。这条把"回来了就自动重试"补上，不需要用户去点。
  useEffect(() => {
    if (!renderer) return
    const onVisible = () => {
      if (document.visibilityState === 'visible') renderer.retryFailed()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [renderer])

  // 表情与动作来自同一次 model3.json 读取，放在一个状态里：分成两份会让
  // 「刚换模型」的那一帧出现表情是新的、动作还是旧的。
  // 连带 url 一起存：换模型时旧清单不能先闪一下。
  const [metaState, setMetaState] = useState<{
    url: string
    expressions: ModelExpressionEntry[]
    motions: ModelMotionGroup[]
  }>({ url: '', expressions: [], motions: [] })

  // 摄像头动捕：启停、监视窗、房主策略联动都在钩子里。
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
  // 房主与服务器管理员自己永远看得到角色，否则他也没法再右键改回来；其余人
  // 跟着房间策略走。
  //
  // 注意这里**不能**用「能上传模型」当豁免：模型库改成服务端公共之后，任何
  // 登录用户都能上传，拿它当条件等于「对观众显示角色」这个开关对除游客以外
  // 的所有人失效。
  const canShowLayer = isHost || isServerAdmin || policy.showToViewers

  // 「对观众显示角色」被关掉时，这一层以前是**静默消失**：观众看不到角色，
  // 也不知道是房主关的，只会以为功能坏了（尤其是刚进房就看到一片空白）。
  // 这里在隐藏期间说一次状态——不渲染任何东西，只解释「为什么没有」。
  // 房主与服务器管理员不受影响（他们永远看得见），所以不会走到这条分支。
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

  // ---- 2. 原生全屏时搬进 top layer ----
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

  // ---- 3. 内置模型清单 ----
  useEffect(() => {
    let cancelled = false
    void loadBuiltinModels().then((list) => {
      if (!cancelled) setBuiltins(list)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // ---- 4. 公共模型库（服务端级，任何房间共用）----
  //
  // 刷新用「版本号 + effect」而不是在事件里直接 setState：上传/删除之后
  // 只是把版本号加一，真正的取数留在 effect 里，避免多处各写一遍 promise 链，
  // 也满足 react-hooks 对「effect 内不要同步 setState」的要求。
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

  // ---- 4b. 我的模型有哪些表情 ----
  const myModelUrl = effModelId
    ? resolveModelUrl({ kind: effKind, modelId: effModelId })
    : ''
  // 换模型的过程中（url 已变、清单还没回来）一律当空：宁可少两个按钮，
  // 也不要拿上一个模型的动作名去点新模型。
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

  // ---- 7. 默认模型：进房即有角色（房主统一了角色就不用挑） ----
  //
  // 判断用 `myModelId` 而不是生效模型：统一角色时生效模型是房间定的，这里若
  // 拿它做判断就永远不会补默认值，房主一关统一自己反而没角色了。
  //
  // `removedNow` 必须进依赖：角色被删除期间不补默认模型（否则「删除」会被
  // 这条 effect 立刻撤销——这正是以前"藏了又自己冒出来"的来源）。
  useEffect(() => {
    if (removedNow || unifiedActive || myModelId || builtins.length === 0)
      return
    setMyModel('builtin', builtins[0].id)
  }, [removedNow, unifiedActive, myModelId, builtins, setMyModel])

  // ---- 7b. 大小：纯本机偏好，跟手即可 ----
  //
  // 大小不再同步（各端可以各自决定自己看到的角色多大），所以滑杆没有网络成本：
  // 拖动期间直接改渲染器的 selfScale，停手 250ms 才写一次 store（localStorage）。
  // 以前每经过一档都要上行 live2d-config，服务端把本人标成「新成员」并广播
  // 整张名册，这套风暴随着「不同步」一起消失了。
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

  // 进房 / 重新加载引擎时把记忆里的大小推给渲染器：默认值是 1，不推的话
  // 用户上次调好的比例会一直不生效，直到他再碰一次滑杆。
  useEffect(() => {
    renderer?.setSelfScale(myScale)
  }, [renderer, myScale])

  // 别人的大小：本机偏好，按显示名记账（下次进房还生效），只影响我的画面。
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

  // ---- 8. 声明自己的模型（只有换模型 / 删除才发）----
  //
  // 用「生效模型」而不是「我选的模型」：房主统一角色时服务端名册也跟着统一，
  // 各端画出来的才是同一个。
  //
  // 大小不在这里（它已经不同步），所以这条 effect 的依赖表里没有 myScale：
  // 以前把滑杆塞进来，一次拖动能触发二三十次全房间广播。
  //
  // ack 是唯一能知道「服务端有没有收下这个模型」的地方，必须接住：房间满 12 个、
  // 模型已被别人删掉、模型标识不合法、自定义地址只有房主能设——这几种以前全是
  // 静默失败，用户看到的只是「选了模型却没有角色」。
  // 同一条错误只提示一次：这条 effect 会在重连等情况下重跑，重复弹窗只是噪音。
  const declareErrorRef = useRef('')
  useEffect(() => {
    if (!socket || !roomId) return
    // 独立窗口用的是同一个账号、同一份本机偏好，但它不是"我"的那条连接：
    // 在这里声明会在名册里多出一只同名的角色（自己的角色变成两只）
    if (solo) return
    if (!effModelId) {
      // 只在「已删除」时撤回声明：刚进房还没挑模型时不必先 clear 一次，
      // 否则别人那边会先看到角色消失再出现。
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
        // 没有回执（断线）不当成失败：那种情况下重连会自己重发一次。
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

  // ---- 8c. 右键角色呼出设置 ----
  //
  // 监听 window（capture）而不是宿主 div：div 是 pointer-events:none，收不到
  // 事件。命中角色时 preventDefault + stopPropagation，否则底下的视频/列表会
  // 同时弹出它们自己的右键菜单。
  const closeMenu = useCallback(() => {
    setMenu((prev) => (prev.open ? { ...prev, open: false } : prev))
  }, [])

  /**
   * 菜单里的「独立窗口」。
   *
   * 顺序与评论独立窗口一致：桌面壳能开窗就用壳的窗口（透明、可置顶，能当桌面
   * 挂件压在别的程序上），否则走浏览器弹窗；两条都不通时只留一条日志（这个
   * 按钮本身就是"打开一个窗口"，没有窗口就没有地方放提示）。
   * 位置在 closeMenu 之后定义——依赖表里引用它，写在前面会撞 TDZ。
   */
  const handleOpenWindow = useCallback(async () => {
    if (!roomId) return
    closeMenu()
    // 桌面壳能开窗就用壳的窗口（透明 + 置顶，这才是"桌面挂件"该有的样子）
    if (desktopWindowAvailable && (await openDesktopLive2DWindow(roomId)))
      return
    // 否则退回浏览器弹窗（电脑浏览器里可用；桌面壳里多半会被吞掉）
    if (openLive2DBrowserWindow(roomId)) return
    // 两条路都走不通时不再弹提示：这个按钮本身就是「打开一个窗口」，没有窗口
    // 就没有地方放提示，只能留痕迹给日志（i18n 词典里也没有现成的失败文案）。
    console.warn('[live2d] 独立窗口打开失败：桌面壳窗口与浏览器弹窗都不可用')
  }, [roomId, desktopWindowAvailable, closeMenu])

  // 戳一下：只发事件，不本地乐观应用——各端的抖动都由服务端广播回来触发，
  // 这样"我看到的"和"别人看到的"是同一次互动。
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
      // 别人的角色 → 「对他」的菜单（现在只有戳一下）。以前不管点到谁都是
      // 「我的角色」，在别人身上右键却看到自己的模型名和大小滑杆。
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

  // ---- 8d. 拖拽模式 ----
  //
  // 偏移只在场景里流转（拖动时 10Hz 级别，不进 React），这里只负责两件事：
  // 开关模式，以及松手时把位置记进本机偏好。
  //
  // 位置按「人」记账（不是模型）：我拖了别人的角色，偏的就是他那个人；
  // 换成按模型记，同款模型会互相搬家。位置不上行——以前这里按 60ms 节流发
  // live2d-drag、服务端再转发给全房间，现在每个人只看自己的摆法。
  const nameOf = useCallback(
    (sid: string) => peers.find((item) => item.sid === sid)?.name ?? '',
    [peers]
  )

  const handleDrag = useCallback(
    (sid: string, x: number, y: number, final: boolean) => {
      // 拖动中不写：每帧一次 localStorage 写太重，而且中间值没有意义。
      if (!final || !sid) return
      saveDragPref(
        nameOf(sid),
        sid,
        x,
        y,
        // 老版本只有本人按模型记过位置：顺手把老记录清掉，免得「回到原位」
        // 之后它又被迁移逻辑复活。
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

  /**
   * 把画面上所有角色放回默认站位。
   *
   * 位置既然每个角色都能拖，单清自己那一份会让人以为按钮没生效；而「回到
   * 默认」本来就是「把画面恢复原样」的意思。
   */
  const handleResetAll = useCallback(() => {
    for (const peer of peers) moveDragTo(peer.sid, 0, 0)
    clearAllDragPrefs()
  }, [peers])

  /**
   * 回到默认站位（自己的角色）。
   *
   * 两件事必须一起做，少一件都表现为「按钮没生效」：
   *   1. 场景里的偏移归零（平滑过去，不要瞬移）；
   *   2. 本机记的站位清掉。
   *
   * 位置是纯本机状态，所以这里不需要网络；角色被拖到画面外时，这条路径是
   * **唯一**能把它找回来的入口（右键已经打不中它了）。
   */
  const handleResetPosition = useCallback(() => {
    handleResetOne(mySid)
    closeMenu()
  }, [handleResetOne, mySid, closeMenu])

  // 「别人的角色 → 回到原位」：只动我这台设备上他的偏移，他本人看不到变化。
  // 必须能在这里做——角色被我拖出画面后右键就打不中它了。
  const handleResetPeer = useCallback(() => {
    const target = menu.peer?.sid
    if (!target) return
    handleResetOne(target)
    closeMenu()
  }, [menu.peer, handleResetOne, closeMenu])

  // ---- 8e. 进房 / 有人加入后套回本机记住的位置 ----
  //
  // 每个角色一份（别人也有），触发点是「他在名册里」而不是固定延时；
  // 判据与去重都在 hooks/useDragPrefs。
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

  // ---- 8e. 名字标签跟随拖拽偏移 ----
  //
  // 模型画在 canvas 里，标签与占位卡是 DOM（按槽位定位）。拖拽偏移只在场景
  // 里流转、不进 React，所以这里用一个常驻 rAF 把位移写进 transform：
  // 只在数值真的变了时才写，静止时这个循环几乎不做事。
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
        // 用渲染器里的**实际**偏移：模型贴到画面边界后会被夹住，标签再按
        // 场景里的原始偏移走就会自己飘出屏幕。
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

  // ---- 8f. 别人删掉了我在用的模型 ----
  //
  // 公共库是全服的，删的人可能根本不在这个房间（甚至不在线）。服务端已经把
  // 我的角色从名册里摘掉了，这里负责把**本地选择**也换掉：否则 store 会一直
  // 指着一个不存在的模型，下次进房只会得到「该模型已不存在」的 ack 失败，
  // 或者一张永远加载不出来的占位卡。
  const handleModelRemoved = useCallback(
    (modelId: string) => {
      if (myKind === 'room' && myModelId === modelId) {
        const wasRemoved = removedNow
        const fallback = builtins[0]?.id ?? ''
        clearPeerState(mySid)
        setMyModel('builtin', fallback)
        // setMyModel 会顺手清掉「已删除」：但这次换模型不是为了恢复角色，
        // 用户明确删掉的角色不该因为别人删了一个模型又自己冒出来。
        if (wasRemoved) setRemoved(true)
        else {
          message.warning(
            fallback
              ? t('你用的模型已被删除，已换成默认模型')
              : t('你用的模型已被删除')
          )
        }
      }
      // 统一角色指向它：服务端已关掉统一并广播了新策略，这里只说清原因。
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

  // ---- 9. 收发 ----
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
    // 独立窗口不上报：我的人还坐在主窗口前，让这个小窗的鼠标去抢「我看向哪」
    // 会把所有人的画面弄成两个光标打架
    active: !solo && canShowLayer && Boolean(effModelId),
    tracker,
    // 语音口型是本机偏好：只影响"我的嘴怎么动"，不需要房间级开关
    // （房主那边的 allowFace 管的是摄像头，麦克风电平不出本机）。
    lipSync: voiceLipSync,
  })

  // ---- 10. 动作 ----
  //
  // 注意这里**不能**写 `useLive2DStore.getState()`：编译器把手势回调里任何
  // 以 use 开头的调用都当成 hook（"hook inside callback"），一旦出现就会
  // 放弃编译整个组件，然后每个 useCallback 都被报成
  // preserve-manual-memoization。所以本机状态一律通过依赖表拿。
  const handleSelect = useCallback(
    (kind: Live2DModelKind, modelId: string) => {
      clearPeerState(mySid)
      // setMyModel 会顺手清掉 removed：选模型就是"我要有角色"的动作，
      // 否则用户点了列表却什么都没发生。
      setMyModel(kind, modelId)
    },
    [setMyModel, mySid, clearPeerState]
  )

  /**
   * 删除角色：从房间里撤掉自己的模型，并且**不再自动恢复**。
   *
   * 与旧的「隐藏」相比只有一点不同，但正是问题所在：删除是一种状态
   * （`removed = true`），不是一条"临时记录"。它不需要房间号、不需要在
   * 统一角色时被清理、也不会被默认模型 effect 撤销——恢复只有一条路：
   * 从模型列表里重新选一个（见 handleSelect）。
   *
   * `myModelId` 保持不动：这样选择器仍然高亮"上次用的那个"，点一下就能回来。
   */
  const handleRemove = useCallback(() => {
    // 统一角色期间没有"删掉自己"这回事：全房间同一个模型，删了只会变成
    // "我不在画面里"。UI 已经不给入口，这里再挡一道。
    if (unifiedActive) return
    setRemoved(true)
    // 没有角色了，拖拽模式留着只会让下次选模型时突然冒出一个抓取层
    setDragMode(false)
    closeMenu()
    setSettingsOpen(false)
  }, [unifiedActive, setRemoved, closeMenu])

  // 表情不本地乐观应用：服务端会把同一条广播发回给自己，
  // 这样「自己看到的」和「别人看到的」永远是同一份事实。
  const handleExpression = useCallback(
    (index: number) => {
      emitLive2DAction(socket, roomId, index)
    },
    [socket, roomId]
  )

  /**
   * 播一个动作。
   *
   * 只在本机触发，广播交给渲染器的 pollLocalMotion：那条路本来就在盯着
   * 「本人的动作变了」并上报，两处各发一次会让同一个动作在房间里出现两遍
   * （第二次因为不是"变化"而被接收端忽略，纯属浪费上行）。
   */
  const handleMotion = useCallback(
    (group: string, index: number) => {
      renderer?.playLocalMotion(group, index)
    },
    [renderer]
  )

  // 上传本身只做一件事：把文件传进公共库（所有房间都能选），成功后返回新
  // 模型的 id。**传完拿它干什么由调用方决定**——「我的角色」页是切到自己
  // 身上，「房间设置」页是设为统一模型。以前写死成前者，于是房主开着统一
  // 角色时两边都没有上传入口（我的角色页在统一时不渲染选择器）。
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

  // 从链接导入：落库这一步和上传完全一样（同一个公共库、同一组配额），
  // 区别只在字节是从本地磁盘来还是从某个直链来。这里不碰选择，交给调用方。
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
      // 我选中的正是它（哪怕角色此刻是删除状态，选择器里仍指着它）：退回
      // 第一个内置模型；连内置模型都没有（未随包模型）时直接清空，别让
      // 名册里留一个永远加载不出来的条目。
      if (myKind === 'room' && myModelId === modelId) {
        clearPeerState(mySid)
        const fallback = builtins[0]?.id
        // setMyModel 会把 removed 清掉——但用户是"删了角色"而不是"要换一个
        // 角色"，这里手动把删除状态还回去。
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

  // 房间策略：只发要改的字段，等广播回来才落地（不对开关做乐观更新，
  // 免得「先跳一下又弹回来」）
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

  /**
   * 在「房间设置」里上传：房主点这个按钮的意图就是"用这个当统一模型"。
   *
   * 走 handlePolicy 而不是自己 emit，是为了和那三个开关共用同一条回执路径
   * （失败会弹 message）；统一模型是一次完整写入——三个字段要么都对，要么
   * 都不对，不能只改 id 留下旧的 kind。
   */
  const handleUploadUnified = useCallback(
    async (file: File) => {
      const modelId = await doUpload(file)
      if (!modelId) return
      handlePolicy({ unified: true, unifiedKind: 'room', unifiedId: modelId })
    },
    [doUpload, handlePolicy]
  )

  const openSettings = useCallback(() => {
    // 右下角圆钮和右键菜单里的「角色设置」都会进来：两条路都得在这里重算
    // 挂载点，否则从按钮直接打开（或全屏切换之后再打开）会把面板挂到全屏
    // 子树外面，表现就是「点了没反应」。
    const fs = document.fullscreenElement
    setMenu((prev) => ({
      ...prev,
      open: false,
      root: fs instanceof HTMLElement ? fs : null,
    }))
    setSettingsOpen(true)
  }, [])

  // 自己一定在 visible 里：人一多，按 ord 排到第 7 位的人就再也不会被画出来，
  // 而画面上没有任何东西能说明"你的角色在，只是没画"
  const visible = pickVisiblePeers(
    peers,
    mySid,
    LIVE2D_MAX_RENDERED,
    (p) => p.sid
  )
  const hiddenCount = peers.length - visible.length
  // 谁在说话：数据来自场景里的语音嘴型（也就是驱动嘴部的那一批），所以
  // 标签高亮与嘴的动作永远一致。只在有人进出说话状态时才重渲染。
  const speakingSids = useSpeakingSids()
  /** 这个成员的加载状态。只认本房间的记录，别的房间留下的一律当作没有。 */
  const stateOf = (sid: string): PeerLoadState => {
    const map = peerStates.room === roomId ? peerStates.map : null
    return (map && map[sid]) || EMPTY_PEER_STATE
  }
  // 拖拽模式：只要画面上有角色就能进（自己的删掉了也能摆别人的）。
  const dragActive = canShowLayer && dragMode && visible.length > 0
  // 入口**常驻**，不再「有模型就收起来」：
  //   - 模型加载失败时画面上只剩占位小方块，`renderer.pick` 打不中，右键就没
  //     任何反应——这正是用户最需要打开设置（换/删模型）的时候，收起来等于
  //     把人锁在外面；
  //   - 画布是 pointer-events:none，右键判定走包围盒，摄像头动捕在动、缩放
  //     拉到很小、或者角色被别的浮层挡住时也会漏判，不能把入口押在命中上；
  //   - 房主关掉「对观众显示角色」时，观众这一层是空的，但入口照样要在：
  //     整层消失的话，被关的最惨的那个人反而连"这是被关了"都没处看。
  //     所以这里只条件渲染**画面**，圆钮与设置弹窗始终存在。

  return createPortal(
    <div
      ref={hostRef}
      data-live2d-host=""
      style={{
        position: 'fixed',
        inset: 0,
        // 独立窗口里整页只有角色，收鼠标事件不会挡住任何东西，反而能让外壳
        // 知道「鼠标进来了」从而亮出置顶/关闭工具条（房间页必须穿透，否则
        // 视频控件、双击全屏全被吃掉）
        pointerEvents: solo ? 'auto' : 'none',
        zIndex: 60,
      }}
    >
      {/* 房主关掉「对观众显示角色」时，只关画面，不关入口（见上面的说明）。
          canvas 不挂载 → 引擎也不会加载，隐藏期间没有额外的显存开销。 */}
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
                    // 占位卡是 DOM，直接自己收右键；否则这个角色就成了唯一
                    // 没有入口的那一格（模型没画出来时 pick 打不中）。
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
        // 一起听时底部中央是悬浮播放条（桌面 35~100、手机贴边），贴底的
        // 提示会被压在里面，所以抬到播放条之上；一起看 / 投屏仍贴画布底边。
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
        // 引擎失败提示：右下角是「角色设置 / 动捕监视窗」的竖列，引擎失败时
        // 监视窗仍然可能被打开（动捕与渲染是两条独立的链路），压在它下面
        // 等于把这条唯一的线索藏起来。
        //
        // 一起听时本来落在左下角，但底部播放条（bottom 35~100）会把它盖住，
        // 而左下角此时正是入口按钮列，所以抬到按钮列之上。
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

      {/* 入口竖列：**按房间模式分两侧**。
          - 一起听：左下角。右侧是 MusicSideDock 的工具坞（语音/房间状态/
            流量三条竖线把手），右下角还有播放条的右端，只有左侧是空的。
          - 一起看 / 投屏：右下角原位（语音钮 bottom-6 → 这里 84 → 动捕
            预览 144），与改造前一致。
          列方向用 flex-col-reverse：DOM 里角色设置在前、动捕预览在后，
          视觉上预览在上、角色在下，与原来「从语音钮往上接」的层次相同，
          锚点改成 bottom 后也不会因为预览展开而顶到顶栏。 */}
      <div
        className={cn(
          'absolute flex flex-col-reverse gap-3',
          mode === 'listen-together'
            ? // 一起听的底部中央是 65px 高的悬浮播放条（桌面底距 35px、手机
              // 10px + 安全区），从 112px 起才不压住它；手机上播放条几乎
              // 贴边，按钮同步退到 84px + 安全区。
              'left-4 bottom-[112px] items-start max-md:bottom-[calc(94px+env(safe-area-inset-bottom))]'
            : 'right-6 bottom-[84px] items-end'
        )}
        style={{
          pointerEvents: 'none',
          zIndex: 20,
          // 独立窗口不放入口（改模型/动捕都在主窗口做），留着只会挡住角色
          display: solo ? 'none' : undefined,
        }}
      >
        {/* 入口常驻（含房主关掉「对观众显示角色」时）：那是唯一能换/删模型、
            能知道"为什么看不到角色"的地方，见上面那段说明。 */}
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

        {/* 动捕监视窗 / 收起后的入口：与角色设置同一列，锚在 bottom 上，
            展开时**向上**生长（容器是 flex-col-reverse），不会顶到顶栏，
            也不会盖住下面的角色设置钮。 */}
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

      {/* 拖拽模式：给画面上每个角色套一个抓取层 + 顶部提示条。
          提示条的门禁交给它自己：模型还没加载出来时框是隐藏的，但「完成 /
          回到默认」仍然可点，用户不会被卡在模式里出不来。 */}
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

      {/* 设置弹窗：独立窗口里没有入口打开它（入口在房间页），也没必要把
          模型清单/上传那套挂进一个只负责展示的小窗 */}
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
          // 「我选的那个模型不在服务端库里了」：只有清单确实取到过才敢下这个
          // 结论（加载失败时会误判成"你的模型被删了"，那比不说更吓人）。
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
