/** 播放器引擎统一接口与源数据结构，供各引擎在同一抽象下调度 */
import type { MediaFormat } from '@/lib/mediaFormat'

/** 引擎类型：videojs10 与 videojs10-dash（自研 MPD + dash.js 5.2.0） */
export type EngineType =
  'hls' | 'flv' | 'direct' | 'playsvideo' | 'videojs10' | 'videojs10-dash'

/** seek 结果：success、needReload（需 forceReload）、busy（并发 seek）、message */
export interface SeekResult {
  success: boolean
  message?: string
  needReload?: boolean
  busy?: boolean
}

/** DASH 引擎控制器抽象，供 usePlayerSource 与 seek-service 共用 */
export interface PlayerController {
  /** 挂载媒体源；@param startTime 起播偏移  @returns blob URL（切换时 revoke） */
  attach(startTime?: number): Promise<string>
  /** seek 到目标时间，不重建媒体源 */
  seekTo(targetTime: number): Promise<SeekResult>
  /** 清理所有资源（MediaSource / dash.js 实例 / blob URL） */
  cleanup(): void
  /** 是否已 attach（包括 seeking 状态） */
  readonly isAttached: boolean
  /** 是否正在 seek */
  readonly isSeeking: boolean
}

/** 引擎 attach 所需的源字段最小集，各引擎按需读取 */
/** FLV 直播运行时事件：连接中、播放中、失败、已停止，由引擎内部重连 */
export interface FlvRuntimeEvents {
  /** flv.js ERROR：引擎将按指数退避内部重连，attempt/max 描述当前进度 */
  onRetrying?: (attempt: number, max: number) => void
  /** 流可用（MEDIA_INFO / loadedmetadata），重连成功计数复位 */
  onReady?: () => void
  /** 指数退避重连耗尽后的最终失败 */
  onExhausted?: (message: string) => void
  /** 推流端停止（直播流不应触发 LOADING_COMPLETE，触发即流结束） */
  onStreamEnd?: () => void
  /** 网络层统计（约每秒一次）；fps 由消费方按 decodedFrames 差值计算 */
  onStatistics?: (info: {
    speed: number
    decodedFrames: number
    droppedFrames: number
  }) => void
}

export interface PlayerSource {
  /** 视频流 URL（MSE 引擎下为视频 m4s 片段 URL；其他引擎为完整媒体 URL） */
  url: string
  /** DASH 音频流 URL（仅 MSE 引擎使用） */
  audioUrl?: string
  /** 媒体容器格式（用于引擎选择与格式预检） */
  format?: MediaFormat
  /** 视频编码（仅 MSE 引擎用于构造 MIME） */
  videoCodec?: string
  /** 音频编码（仅 MSE 引擎用于构造 MIME） */
  audioCodec?: string
  /** 防盗链 headers（由后端 resolve 返回，走代理时使用） */
  headers?: Record<string, string>
  /** 直播标记：启用 isLive 模式（延迟追赶、SourceBuffer 清理、指数退避重连） */
  isLive?: boolean
  /** 直播线路 CLI：true 时本机直连 CDN，不经服务器；连续失败会自动回退代理 */
  liveDirect?: boolean
  /** FLV 运行时事件出口，供 UI 驱动连接状态机与统计 */
  flvRuntimeEvents?: FlvRuntimeEvents
  /** 从目标时间附近开始加载：先取 init segment 再按字节偏移拉分片，避免从头下载 */
  startTime?: number
  /** 媒体总时长（秒，后端权威值）：fMP4 的 mvhd.duration 为 0，需覆盖 video.duration */
  duration?: number
  /** 视频 blob（缓冲模式）：dash.js 用本地 blob URL，零流量、seek 无延迟；须与 audioBlob 成对 */
  videoBlob?: Blob
  /** 音频 blob（缓冲模式），与 videoBlob 配对 */
  audioBlob?: Blob
  /** playsvideo 开关：true 允许（默认），false 强制原生直连且失败不回退 */
  playsvideoEnabled?: boolean
  /** 直链模式：直连失败不回退代理，错误直接抛给调用方（避免服务器带宽悄悄跑满） */
  noProxyFallback?: boolean
  /**
   * attach 进度回调：stage 为引擎阶段（probe/index/ffmpeg/seg0/decision/workers/segments）。
   * 用于 loading 态展示，区分慢源与死源；不可序列化，不参与广播/存储
   */
  onAttachProgress?: (stage: string, detail?: string) => void
}

/** 引擎 attach 结果：清理函数与可选 blob URL */
export interface EngineAttachResult {
  /** 清理函数：卸载引擎资源（hls.js / flv.js 实例、MSE controller、dash.js 实例等） */
  cleanup: () => void
  /** 引擎创建的 blob URL（需由调用方在切换时 revokeObjectURL） */
  blobUrl?: string
  /** DASH 引擎控制器实例（PlayerController），供外部 seekTo */
  player?: PlayerController
}

/** 播放器引擎统一接口：attach 挂载媒体源并返回清理 handle */
export interface PlayerEngine {
  readonly type: EngineType
  /** 挂载媒体源；metadata 就绪（readyState >= 1）后 resolve，调用方可安全设置 currentTime */
  attach(
    video: HTMLVideoElement,
    source: PlayerSource
  ): Promise<EngineAttachResult>
}
