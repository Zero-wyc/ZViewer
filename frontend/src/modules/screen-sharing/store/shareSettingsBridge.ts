/**
 * 共享设置的跨组件桥：设置真相在 WebrtcSharePage 的 Piik 会话里，卡片在下方的控制卡片区，只读消费
 * 卡片不要另存 settings（会出现两处真相）；共享页或卡片卸载时必须 clear()
 */
import { create } from 'zustand'
import type { CaptureDevice } from '../core/capture-devices'
import type { QualityPresetId, ResolutionPreset } from '../constants'
import type {
  CaptureSource,
  WebrtcShareMediaSettings,
} from '../utils/mediaSettingsStorage'

/** 卡片交互转交共享页处理，改设置即下发到会话 */
export interface ShareSettingsActions {
  onPresetChange: (id: QualityPresetId) => void
  onResolutionChange: (preset: ResolutionPreset) => void
  onFrameRateChange: (fps: number) => void
  onDegradationChange: (preference: RTCDegradationPreference) => void
  onAudioBitrateChange: (bitrate: number) => void
  onSystemAudioChange: (enabled: boolean) => void
  onMicrophoneChange: (enabled: boolean) => void
  onCaptureSourceChange: (source: CaptureSource) => void
  onCameraDeviceChange: (deviceId: string) => void
}

/**
 * 桌面壳独占的「捕获设置」入口。
 *
 * 画面与声音由壳原生采集（进程/窗口/屏幕、按进程取声），浏览器里没有等价能力，
 * 所以这一项为 null 时卡片不渲染它——普通浏览器只走 getDisplayMedia。
 */
export interface ShareSettingsCapture {
  /** 当前选择的摘要：画面：… ｜ 声音：… */
  summary: string
  /** 打开捕获设置对话框 */
  open: () => void
  /** 正在按新设置重采，期间入口禁用 */
  applying: boolean
}

export interface ShareSettingsBinding {
  settings: WebrtcShareMediaSettings
  /** 是否正在共享，决定哪些项能热改 */
  isSharing: boolean
  switchingResolution: boolean
  switchingSource: boolean
  cameras: CaptureDevice[]
  actions: ShareSettingsActions
  /** 只有桌面壳内嵌页才有值 */
  capture: ShareSettingsCapture | null
}

interface ShareSettingsBridgeState {
  /** 共享页未挂载（观众端、一起看模式）时为 null */
  binding: ShareSettingsBinding | null
  publish: (binding: ShareSettingsBinding) => void
  clear: () => void
}

export const useShareSettingsBridge = create<ShareSettingsBridgeState>(
  (set) => ({
    binding: null,
    publish: (binding) => set({ binding }),
    clear: () => set({ binding: null }),
  })
)
