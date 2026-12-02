import { useEffect, useRef } from 'react'
import type { Socket } from 'socket.io-client'
import { LIVE2D_EVENT } from '../constants'
import {
  LIVE2D_DEFAULT_POLICY,
  LIVE2D_POSE_FLAG,
  rowToPeer,
  type Live2DActionPayload,
  type Live2DConfigAck,
  type Live2DModelRemovedPayload,
  type Live2DPatchPayload,
  type Live2DPokePayload,
  type Live2DPolicy,
  type Live2DPolicyPayload,
  type Live2DSnapshotPayload,
} from '../types'
import {
  captureSmooth,
  clearScene,
  listEntries,
  removePeer,
  restoreSmooth,
  setFace,
  setRemotePointer,
  setVoiceMouth,
  upsertPeer,
} from '../core/scene'
import { resolveModelUrl } from '../core/model-url'
import { useLive2DStore } from '../store/live2dStore'
import type { Live2DRenderer } from '../core/live2d-renderer'

// 房间通道：接收快照与增量 → 写场景并通知渲染器，同时维护低频名册
//
// 指针坐标刻意不写进 React：进来的是 10Hz 增量，写 state 会让房间页每秒重渲染十次

export interface UseLive2DSyncOptions {
  socket: Socket | null
  roomId: string
  renderer: Live2DRenderer | null
  /**
   * 公共库模型被删除，房间里有人的角色因此消失
   *
   * 宿主负责换回默认模型并说明原因：钩子拿不到内置模型清单，也不该决定提示文案
   */
  onModelRemoved?: (modelId: string) => void
}

/** 可选数值：缺项返回 undefined，让场景保持上一帧 */
function optional(value: number | undefined): number | undefined {
  return value === undefined || value === null ? undefined : Number(value)
}

function aspectRatio(): number {
  const w = window.innerWidth || 1
  const h = window.innerHeight || 1
  return w / h
}

export function useLive2DSync({
  socket,
  roomId,
  renderer,
  onModelRemoved,
}: UseLive2DSyncOptions): void {
  // 回调用 ref 转一手：它依赖我的模型选择，直接进依赖表会让订阅每次换模型都
  // 重建，连带重发 live2d-request，快照回来又要 clearScene，画面白重载一次
  const removedSinkRef = useRef(onModelRemoved)
  useEffect(() => {
    removedSinkRef.current = onModelRemoved
  }, [onModelRemoved])

  // 渲染器异步就绪，晚于本 hook，所以进依赖表：就绪时重订阅并重新拉快照
  useEffect(() => {
    if (!socket || !roomId) return
    const setPeers = useLive2DStore.getState().setPeers
    const setPolicy = useLive2DStore.getState().setPolicy

    // 名册变化后同步渲染器：新增的加载、消失的移除，名册写回 store
    const syncRenderer = () => {
      const entries = listEntries()
      const alive = new Set(entries.map((e) => e.peer.sid))
      if (renderer) {
        for (const entry of entries) {
          renderer.sync(entry.peer.sid, resolveModelUrl(entry.peer))
        }
        renderer.prune(alive)
      }
      setPeers(entries.map((e) => e.peer))
    }

    const applyPolicy = (raw?: Partial<Live2DPolicy>) => {
      if (!raw) return
      // 缺字段按「不限制」处理，免得某个字段没下发就把所有人的角色藏了
      setPolicy({
        ...LIVE2D_DEFAULT_POLICY,
        ...raw,
        unified: raw.unified === true,
        unifiedId: raw.unifiedId || undefined,
        unifiedKind: raw.unifiedKind || undefined,
      })
    }

    const onSnapshot = (payload: Live2DSnapshotPayload) => {
      if (!payload || payload.roomId !== roomId) return
      // 先留一份连续量：快照条目是初值，直接换会让所有人瞬移回默认槽位、表情归中性
      const prev = captureSmooth()
      clearScene()
      for (const row of payload.models ?? []) {
        const peer = rowToPeer(row)
        if (peer.sid) upsertPeer(peer)
      }
      restoreSmooth(prev)
      applyPolicy(payload.policy)
      syncRenderer()
    }

    const onPolicy = (payload: Live2DPolicyPayload) => {
      if (!payload || payload.roomId !== roomId) return
      applyPolicy(payload.policy)
    }

    const onPatch = (payload: Live2DPatchPayload) => {
      if (!payload || payload.roomId !== roomId) return
      let membershipChanged = false

      if (payload.r?.length) {
        for (const sid of payload.r) {
          removePeer(sid)
          membershipChanged = true
        }
      }
      if (payload.add?.length) {
        for (const row of payload.add) {
          const peer = rowToPeer(row)
          if (peer.sid) upsertPeer(peer)
        }
        membershipChanged = true
      }
      if (payload.u?.length) {
        // 指针/面部增量走模块级场景，不经 React
        const ar = aspectRatio()
        for (const row of payload.u) {
          const sid = String(row[0] ?? '')
          if (!sid) continue
          setRemotePointer(
            sid,
            Number(row[1]),
            Number(row[2]),
            Number(row[3]),
            ar
          )
          const mouth = row[4]
          const eyes = row[5]
          // 行长区分状态（见 live2dStateRow）：4 只有视线，5 语音口型（只有嘴），
          // 9 整脸动捕，19 整脸 + 3D + 眼球 + 掩码
          if (mouth !== undefined && eyes === undefined) {
            // 只写嘴：语音没有睁眼与表情的对应物，动了就等于宣称对方的眼眉归我管
            setVoiceMouth(sid, Number(mouth))
          } else if (mouth !== undefined && eyes !== undefined) {
            // form/brow/roll 是必填老字段，缺省按中性，否则旧端会永远停在笑脸上
            //
            // 3D 与眼球是可选新字段，缺了必须保持上一帧（undefined），填中性
            // 等于宣称这一帧正对镜头，头部会每收一包归位一次
            setFace(sid, Number(mouth), Number(eyes), {
              form: row[6] === undefined ? 0.5 : Number(row[6]),
              brow: row[7] === undefined ? 0.5 : Number(row[7]),
              roll: row[8] === undefined ? 0.5 : Number(row[8]),
              headX: optional(row[9]),
              headY: optional(row[10]),
              offX: optional(row[11]),
              offY: optional(row[12]),
              depth: optional(row[13]),
              gazeX: optional(row[14]),
              gazeY: optional(row[15]),
              eyeLeft: optional(row[16]),
              eyeRight: optional(row[17]),
              // 末位位掩码：只有真正开着 3D/眼球跟随的发送端才置位；
              // 缺位（老服务端）时头部继续交给 focus
              headActive: (Number(row[18] ?? 0) & LIVE2D_POSE_FLAG.HEAD) !== 0,
              eyeActive: (Number(row[18] ?? 0) & LIVE2D_POSE_FLAG.EYE) !== 0,
            })
          }
        }
      }

      // payload.d 刻意忽略：位置是本机偏好，写回场景后别人一拖我的画面就跟着动。
      // 老客户端仍发 live2d-drag，服务端也照旧转发，这里直接丢掉

      if (membershipChanged) syncRenderer()
    }

    // 表情与动作都是瞬时事件，不进名册也不进场景，直接交给渲染器
    const onAction = (payload: Live2DActionPayload) => {
      if (!payload || payload.roomId !== roomId) return
      if (!payload.sid) return
      if (payload.g) {
        renderer?.playMotion(payload.sid, payload.g, Number(payload.i))
        return
      }
      renderer?.playExpression(payload.sid, Number(payload.e))
    }

    // 名册已由同一批 rem 行清干净，这里只把「选择失效」交回宿主
    const onModelRemoved = (payload: Live2DModelRemovedPayload) => {
      if (!payload || payload.roomId !== roomId || !payload.modelId) return
      removedSinkRef.current?.(payload.modelId)
    }

    // 戳一下：各端把被戳的角色抖一下，纯本地动画，不进名册与场景
    const onPoke = (payload: Live2DPokePayload) => {
      if (!payload || payload.roomId !== roomId || !payload.target) return
      renderer?.poke(payload.target)
    }

    socket.on(LIVE2D_EVENT.SNAPSHOT, onSnapshot)
    socket.on(LIVE2D_EVENT.PATCH, onPatch)
    socket.on(LIVE2D_EVENT.ACTION, onAction)
    socket.on(LIVE2D_EVENT.POLICY, onPolicy)
    socket.on(LIVE2D_EVENT.MODEL_REMOVED, onModelRemoved)
    socket.on(LIVE2D_EVENT.POKE, onPoke)

    // 挂载即拉：join 时服务端的推送往往早于 effect 挂载，已经丢了
    socket.emit(LIVE2D_EVENT.REQUEST, { roomId })

    return () => {
      socket.off(LIVE2D_EVENT.SNAPSHOT, onSnapshot)
      socket.off(LIVE2D_EVENT.PATCH, onPatch)
      socket.off(LIVE2D_EVENT.ACTION, onAction)
      socket.off(LIVE2D_EVENT.POLICY, onPolicy)
      socket.off(LIVE2D_EVENT.MODEL_REMOVED, onModelRemoved)
      socket.off(LIVE2D_EVENT.POKE, onPoke)
    }
  }, [socket, roomId, renderer])

  // 换房或卸载时清空：场景是模块级的，不清会串房；策略同理，否则下一房间
  // 会先按上一个房间的规矩渲染一帧
  useEffect(() => {
    return () => {
      clearScene()
      const store = useLive2DStore.getState()
      store.setPeers([])
      store.setPolicy(LIVE2D_DEFAULT_POLICY)
    }
  }, [roomId])
}

/** 声明或清空自己的模型，ack 带回服务端应用后的全量名册 */
export function emitLive2DConfig(
  socket: Socket | null,
  roomId: string,
  payload: {
    action: 'set' | 'clear'
    kind?: string
    modelId?: string
    /**
     * 已废弃：大小改成本机偏好，不再上行
     *
     * 保留只因服务端仍接受这个字段（老客户端会带），新代码不要再传
     */
    scale?: number
  },
  onDone?: (ack: Live2DConfigAck | null) => void
): void {
  if (!socket || !roomId) return
  socket.emit(
    LIVE2D_EVENT.CONFIG,
    { roomId, ...payload },
    (ack: Live2DConfigAck) => {
      onDone?.(ack ?? null)
    }
  )
}

/** 触发表情，服务端广播给整个房间（含自己），本地不做乐观应用 */
export function emitLive2DAction(
  socket: Socket | null,
  roomId: string,
  index: number
): void {
  if (!socket || !roomId) return
  if (!Number.isInteger(index) || index < 0) return
  socket.emit(LIVE2D_EVENT.ACTION, { roomId, e: index })
}

/**
 * 戳一下某个人的角色
 *
 * 不做本地乐观应用，响应由服务端广播回来触发，我看到的和别人看到的是同一次事件。
 * 戳失败（太快、对方刚离开）静默
 */
export function emitLive2DPoke(
  socket: Socket | null,
  roomId: string,
  target: string
): void {
  if (!socket || !roomId || !target) return
  socket.emit(LIVE2D_EVENT.POKE, { roomId, target })
}

/**
 * 广播本人的动作
 *
 * 不做本地乐观应用：本人模型已在播这个动作，服务端回声会被渲染器按 lastMotion 丢掉
 */ export function emitLive2DMotion(
  socket: Socket | null,
  roomId: string,
  group: string,
  index: number
): void {
  if (!socket || !roomId || !group) return
  if (!Number.isInteger(index) || index < 0) return
  socket.emit(LIVE2D_EVENT.ACTION, { roomId, g: group, i: index })
}

/**
 * 房主修改房间级策略，只发要改的字段，服务端按增量合并并广播
 *
 * 不做本地乐观更新：策略影响所有人，等广播落地，避免开关先跳一下又弹回来
 */
export function emitLive2DPolicy(
  socket: Socket | null,
  roomId: string,
  patch: Partial<Omit<Live2DPolicy, 'unifiedKind' | 'unifiedId'>> & {
    unifiedKind?: string
    unifiedId?: string
  },
  onDone?: (ok: boolean, message?: string) => void
): void {
  if (!socket || !roomId) return
  socket.emit(
    LIVE2D_EVENT.POLICY_SET,
    { roomId, ...patch },
    (ack?: { success?: boolean; message?: string }) => {
      onDone?.(ack?.success === true, ack?.message)
    }
  )
}
