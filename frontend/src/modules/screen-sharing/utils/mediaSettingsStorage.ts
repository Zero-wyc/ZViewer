import type { ResolutionPreset } from '../constants'
import {
  AUDIO_BITRATE_OPTIONS,
  DEGRADATION_OPTIONS,
  RESOLUTION_PRESETS,
} from '../constants'
import {
  MAX_CUSTOM_FRAMERATE,
  MIN_CUSTOM_FRAMERATE,
  maxFramerateForResolution,
} from './frame-rate'

/**
 * 屏幕共享媒体设置的 localStorage 持久化：上次的帧率、分辨率、音频选择下次进房恢复
 * 不存码率（交给浏览器拥塞控制），旧字段 maxBitrateMbps 读取时忽略
 */

const STORAGE_KEY = 'zviewer.webrtc-share.settings.v1'

export interface WebrtcShareMediaSettings {
  frameRate: number
  shareSystemAudio: boolean
  shareMicrophone: boolean
  resolutionPreset: ResolutionPreset
  /** 画面偏好：带宽不足时保清晰度还是保流畅 */
  degradationPreference: RTCDegradationPreference
  /** 系统声音码率（bps） */
  maxAudioBitrate: number
  /** 采集源：屏幕或摄像头 */
  captureSource: CaptureSource
  /** 摄像头设备 id，空串表示由浏览器选默认 */
  cameraDeviceId: string
}

export type CaptureSource = 'screen' | 'camera'

const DEFAULTS: WebrtcShareMediaSettings = {
  frameRate: 30,
  shareSystemAudio: false,
  shareMicrophone: false,
  resolutionPreset: '1080p',
  degradationPreference: 'balanced',
  maxAudioBitrate: 128_000,
  captureSource: 'screen',
  cameraDeviceId: '',
}

/** 帧率合法性：1~240 的整数，自定义档位不受预设限制 */
function isValidFrameRate(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_CUSTOM_FRAMERATE &&
    value <= MAX_CUSTOM_FRAMERATE
  )
}

/** 读取持久化设置；缺失/损坏/字段非法时逐字段回退默认值 */
export function loadMediaSettings(): WebrtcShareMediaSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULTS }
    const parsed = JSON.parse(raw) as Partial<WebrtcShareMediaSettings>
    const resolutionPreset =
      parsed.resolutionPreset &&
      RESOLUTION_PRESETS.includes(parsed.resolutionPreset)
        ? parsed.resolutionPreset
        : DEFAULTS.resolutionPreset
    const storedFrameRate = isValidFrameRate(parsed.frameRate)
      ? parsed.frameRate
      : DEFAULTS.frameRate
    return {
      // 帧率再按分辨率夹一次：4K 上限 64fps，超出的存储值会让采集被直接拒绝
      frameRate: Math.min(
        storedFrameRate,
        maxFramerateForResolution(resolutionPreset)
      ),
      shareSystemAudio:
        typeof parsed.shareSystemAudio === 'boolean'
          ? parsed.shareSystemAudio
          : DEFAULTS.shareSystemAudio,
      shareMicrophone:
        typeof parsed.shareMicrophone === 'boolean'
          ? parsed.shareMicrophone
          : DEFAULTS.shareMicrophone,
      resolutionPreset,
      // 旧设置缺少这两个字段时逐字段回默认
      degradationPreference: DEGRADATION_OPTIONS.some(
        (option) => option.value === parsed.degradationPreference
      )
        ? (parsed.degradationPreference as RTCDegradationPreference)
        : DEFAULTS.degradationPreference,
      maxAudioBitrate: AUDIO_BITRATE_OPTIONS.some(
        (option) => option.value === parsed.maxAudioBitrate
      )
        ? (parsed.maxAudioBitrate as number)
        : DEFAULTS.maxAudioBitrate,
      // 采集源缺省为共享屏幕
      captureSource:
        parsed.captureSource === 'camera' ? 'camera' : DEFAULTS.captureSource,
      cameraDeviceId:
        typeof parsed.cameraDeviceId === 'string'
          ? parsed.cameraDeviceId
          : DEFAULTS.cameraDeviceId,
    }
  } catch {
    return { ...DEFAULTS }
  }
}

/** 保存设置，localStorage 不可用时静默失败 */
export function saveMediaSettings(settings: WebrtcShareMediaSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // ignore
  }
}

/**
 * 观众音量独立存储：同一浏览器可同时当房主与观众，两边音量语义不同
 * 房主调麦克风增益，观众调画面里的系统声
 */
const VIEWER_VOLUME_KEY = 'zviewer.webrtc-share.viewerVolume.v1'

export const VIEWER_VOLUME_MAX = 2

/** 读取上次的观众音量，越界或损坏时回 1（原始音量） */
export function loadViewerVolume(): number {
  try {
    const raw = localStorage.getItem(VIEWER_VOLUME_KEY)
    if (raw === null) return 1
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 0 || value > VIEWER_VOLUME_MAX) {
      return 1
    }
    return value
  } catch {
    return 1
  }
}

export function saveViewerVolume(level: number): void {
  try {
    localStorage.setItem(VIEWER_VOLUME_KEY, String(level))
  } catch {
    // ignore
  }
}
