import { Ticker } from 'pixi.js'
import { t } from '@/i18n'

// Cubism Core 是 Live2D 专有运行时，随仓库放在 public/live2d/core/；
// 引擎在 import 时读 window.Live2DCubismCore，因此 Core 必须先以全局脚本加载，再动态 import。
// 按需注入避免登录页下载；引擎包名只在下文 import 和 registerTicker 两行出现

export type Live2DEngine = typeof import('untitled-pixi-live2d-engine/cubism')

/** 模型实例类型，供渲染器标注，避免直接 import 引擎包 */
export type Live2DModelInstance = InstanceType<Live2DEngine['Live2DModel']>

const CORE_SRC = '/live2d/core/live2dcubismcore.min.js'

let corePromise: Promise<void> | null = null
let enginePromise: Promise<Live2DEngine> | null = null

declare global {
  interface Window {
    Live2DCubismCore?: unknown
  }
}

/** 幂等注入 Core，并发调用共享同一个 Promise */
export function ensureCubismCore(): Promise<void> {
  if (typeof window === 'undefined')
    return Promise.reject(new Error('no window'))
  if (window.Live2DCubismCore) return Promise.resolve()
  if (corePromise) return corePromise

  corePromise = new Promise<void>((resolve, reject) => {
    const el = document.createElement('script')
    el.src = CORE_SRC
    el.async = false
    el.onload = () => {
      if (window.Live2DCubismCore) resolve()
      else reject(new Error(t('Cubism Core 已加载但未注册')))
    }
    el.onerror = () => reject(new Error(t('Cubism Core 加载失败')))
    document.head.appendChild(el)
  }).catch((err) => {
    // 失败不缓存，允许重试
    corePromise = null
    throw err
  })

  return corePromise
}

/** 引擎唯一入口：先加载 Core，再动态 import */
export function loadLive2DEngine(): Promise<Live2DEngine> {
  if (!enginePromise) {
    enginePromise = (async () => {
      await ensureCubismCore()
      const mod = await import('untitled-pixi-live2d-engine/cubism')
      // 32MB 满足同屏多个模型开蒙版的需求
      mod.configureCubismSDK({ memorySizeMB: 32 })
      // 按需 import 时引擎无全局 PIXI，需显式注册 Ticker 才会自动更新
      mod.Live2DModel.registerTicker(Ticker)
      return mod
    })().catch((err) => {
      enginePromise = null
      throw err
    })
  }
  return enginePromise
}
