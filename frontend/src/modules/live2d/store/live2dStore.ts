import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { PEER_SCALE_MAX, PEER_SCALE_MIN } from '../core/peer-scale'
import {
  LIVE2D_DEFAULT_POLICY,
  type Live2DModelKind,
  type Live2DPeer,
  type Live2DPolicy,
} from '../types'

// 模型选择与本机开关属于偏好，名册与房间策略是实时状态，不进持久化

/** 与 core/face-tracker 的 Live2DFaceQuality 一致，此处不 import 以免 store 引入 wasm 类型 */
export type Live2DFaceQuality = 'smooth' | 'standard' | 'precise'

interface Live2DStoreState {
  myKind: Live2DModelKind
  myModelId: string
  myScale: number
  /**
   * 已删除自己的角色，不分房间：语义是「我不要角色」而非「暂时藏起来」，
   * 与模型选择同属本机偏好，跨房间与跨会话有效
   * 删除不清 myModelId，重新选中同一模型即恢复，选择器也继续高亮上次那个
   */
  removed: boolean
  /**
   * 动捕精度档位：默认 standard，smooth 的 320×240 在 1080p 屏上会抖，
   * precise 的 30fps 在核显笔记本上开销过大
   */
  faceQuality: Live2DFaceQuality
  /** 3D 头部：三轴旋转 + 6DOF 平移视差 */
  head3d: boolean
  /** 眼球跟随：虹膜驱动 ParamEyeBall */
  eyeTrack: boolean
  /**
   * 语音口型：用麦克风响度推动嘴型，不开摄像头也有口型
   * 只读本机麦克风、不上传音频，静音时不生效
   */
  voiceLipSync: boolean
  /** 名册：低频变化（加入/离开/换模型），高频指针不写这里 */
  peers: Live2DPeer[]
  /** 房间策略：房主设，低频，跟着快照/广播进来 */
  policy: Live2DPolicy

  setMyModel: (kind: Live2DModelKind, modelId: string) => void
  setMyScale: (scale: number) => void
  setFaceQuality: (quality: Live2DFaceQuality) => void
  setHead3d: (enabled: boolean) => void
  setEyeTrack: (enabled: boolean) => void
  setRemoved: (removed: boolean) => void
  setVoiceLipSync: (enabled: boolean) => void
  setPeers: (peers: Live2DPeer[]) => void
  setPolicy: (policy: Live2DPolicy) => void
  reset: () => void
}

const DEFAULTS = {
  myKind: 'builtin' as Live2DModelKind,
  myModelId: '',
  myScale: 1,
  removed: false,
  voiceLipSync: true,
  faceQuality: 'standard' as Live2DFaceQuality,
  head3d: true,
  eyeTrack: true,
}

export const useLive2DStore = create<Live2DStoreState>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      peers: [],
      policy: LIVE2D_DEFAULT_POLICY,
      // 换模型即恢复显示，否则用户点了模型没反应
      setMyModel: (myKind, myModelId) =>
        set({ myKind, myModelId, removed: false }),
      // 滑杆、快捷档与手改过的 localStorage 都经过这里，NaN 或 50 会让模型直接消失
      setMyScale: (myScale) => set({ myScale: clampMyScale(myScale) }),
      setFaceQuality: (faceQuality) => set({ faceQuality }),
      setHead3d: (head3d) => set({ head3d }),
      setEyeTrack: (eyeTrack) => set({ eyeTrack }),
      setRemoved: (removed) => set({ removed }),
      setVoiceLipSync: (voiceLipSync) => set({ voiceLipSync }),
      setPeers: (peers) => set({ peers }),
      setPolicy: (policy) => set({ policy }),
      reset: () =>
        set({ ...DEFAULTS, peers: [], policy: LIVE2D_DEFAULT_POLICY }),
    }),
    {
      name: 'zviewer.live2d.v1',
      version: 6,
      // 旧的 hidden 字段表达的是临时隐藏，不迁移成 removed，
      // 否则老用户升级后角色会凭空消失
      // v5 的 voiceLipSync 与 v6 的动捕三件套按默认值补齐，不构成降级
      migrate: (persisted) => {
        const old = (persisted ?? {}) as Partial<Live2DStoreState>
        return {
          myKind: old.myKind ?? DEFAULTS.myKind,
          myModelId: old.myModelId ?? DEFAULTS.myModelId,
          myScale: clampMyScale(old.myScale),
          removed: false,
          voiceLipSync: old.voiceLipSync ?? DEFAULTS.voiceLipSync,
          faceQuality: normalizeQuality(old.faceQuality),
          head3d:
            typeof old.head3d === 'boolean' ? old.head3d : DEFAULTS.head3d,
          eyeTrack:
            typeof old.eyeTrack === 'boolean'
              ? old.eyeTrack
              : DEFAULTS.eyeTrack,
        }
      },
      // 只持久化本机偏好，名册与策略属于房间状态
      partialize: (state) => ({
        myKind: state.myKind,
        myModelId: state.myModelId,
        myScale: state.myScale,
        removed: state.removed,
        voiceLipSync: state.voiceLipSync,
        faceQuality: state.faceQuality,
        head3d: state.head3d,
        eyeTrack: state.eyeTrack,
      }),
    }
  )
)

/** 档位不存在时回退 standard */
function normalizeQuality(value: unknown): Live2DFaceQuality {
  return value === 'smooth' || value === 'precise' || value === 'standard'
    ? value
    : 'standard'
}

/** 模型大小合法区间，与滑杆、右键菜单同源 */
function clampMyScale(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULTS.myScale
  }
  return Math.min(PEER_SCALE_MAX, Math.max(PEER_SCALE_MIN, value))
}
