/** 播放器模块公共 API：引擎、工具、服务、Hooks 与类型出口 */

export { hlsEngine } from './engines/hls-engine'
export { flvEngine } from './engines/flv-engine'
export { directEngine } from './engines/direct-engine'
export {
  playsVideoEngine,
  isPlaysVideoSupported,
} from './engines/playsvideo-engine'
export { selectEngine, shouldUsePlaysVideo } from './engine-selector'

export { resetVideoElement, waitForMetadata } from './utils'

export {
  isBilibiliMediaUrl,
  buildProxyUrl,
  resolveProxyUrl,
  isLocalUrl,
  isRelativeUrl,
  isCliProxyUrl,
} from './services/url-proxy'

export { usePlayerSource, getActiveEngineType } from './hooks'
export type { UsePlayerSourceOptions, UsePlayerSourceReturn } from './hooks'

export type {
  EngineType,
  PlayerSource,
  EngineAttachResult,
  PlayerEngine,
  PlayerController,
  FlvRuntimeEvents,
  SeekResult,
} from './types'
