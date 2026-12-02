import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '@/i18n'
import {
  FaceTracker,
  type FaceTrackerConfig,
  type Live2DFaceQuality,
} from '../core/face-tracker'

// 摄像头动捕的启停
//
// 申请摄像头只能在点击回调里发起，否则权限弹窗被拦；FaceTracker.create() 是异步的，
// await 之后用户可能已关开关、换房间或卸载，实例必须当场销毁；房主关闭
// 「允许成员动捕」时要真的停 track，不能只把按钮置灰

export interface UseFaceTrackerOptions {
  /** 房主是否允许成员动捕，false 时立刻停摄像头 */
  allowFace: boolean
  /** 精度档位（本机偏好） */
  quality: Live2DFaceQuality
  /** 3D 头部 + 6DOF */
  head3d: boolean
  /** 眼球跟随 */
  eyeTrack: boolean
}

export interface FaceTrackerState {
  /** 实例，null 表示没开；监视窗组件需要它 */
  tracker: FaceTracker | null
  /** 监视窗是否展开；开启动捕时自动展开一次 */
  monitorOpen: boolean
  setMonitorOpen: (open: boolean) => void
  /** 开关三态，给面板渲染用；error 有值时代替通用原因文案 */
  face: { on: boolean; busy: boolean; error: string }
  toggle: () => void
  /** 重新标定：换坐姿或挪动电脑后不必关掉重开 */
  recalibrate: () => void
  stop: () => void
}

export function useFaceTracker({
  allowFace,
  quality,
  head3d,
  eyeTrack,
}: UseFaceTrackerOptions): FaceTrackerState {
  const trackerRef = useRef<FaceTracker | null>(null)
  /**
   * 最新配置
   *
   * start 是 useCallback([])，闭包里的值不会更新，所以配置走 ref，
   * 由下面的 effect 同步到已运行的实例
   */
  const configRef = useRef<FaceTrackerConfig>({ quality, head3d, eyeTrack })
  // 卸载后摄像头还在跑是最糟的泄漏，await 之后必须复查
  const disposedRef = useRef(false)
  const [tracker, setTracker] = useState<FaceTracker | null>(null)
  const [monitorOpen, setMonitorOpen] = useState(false)
  const [face, setFace] = useState({ on: false, busy: false, error: '' })

  const stop = useCallback(() => {
    const current = trackerRef.current
    trackerRef.current = null
    current?.stop()
    setTracker(null)
    setMonitorOpen(false)
    setFace({ on: false, busy: false, error: '' })
  }, [])

  const start = useCallback(async () => {
    if (trackerRef.current) return
    setFace({ on: true, busy: true, error: '' })
    try {
      const instance = await FaceTracker.create({ config: configRef.current })
      // 启动期间用户可能已关开关、离开房间或卸载
      if (disposedRef.current) {
        instance.stop()
        return
      }
      trackerRef.current = instance
      setTracker(instance)
      setMonitorOpen(true)
      setFace({ on: true, busy: false, error: '' })
    } catch (err) {
      setFace({
        on: false,
        busy: false,
        error: err instanceof Error ? err.message : t('摄像头动捕启动失败'),
      })
    }
  }, [])

  const toggle = useCallback(() => {
    if (face.on || face.busy) stop()
    else void start()
  }, [face.on, face.busy, stop, start])

  const recalibrate = useCallback(() => {
    trackerRef.current?.recalibrate()
  }, [])

  // 配置变更同步给已运行实例；未开启时只更新 ref，下次启动直接用新值
  useEffect(() => {
    configRef.current = { quality, head3d, eyeTrack }
    const current = trackerRef.current
    if (current) void current.setConfig(configRef.current)
  }, [quality, head3d, eyeTrack])

  // 房主关闭时立刻停；放进 setTimeout 避免在 effect 里同步 setState
  useEffect(() => {
    if (allowFace) return
    const timer = window.setTimeout(stop, 0)
    return () => window.clearTimeout(timer)
  }, [allowFace, stop])

  useEffect(() => {
    return () => {
      disposedRef.current = true
      trackerRef.current?.stop()
      trackerRef.current = null
    }
  }, [])

  return {
    tracker,
    monitorOpen,
    setMonitorOpen,
    face,
    toggle,
    recalibrate,
    stop,
  }
}
