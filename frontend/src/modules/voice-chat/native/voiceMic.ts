/**
 * 语音麦克风统一走浏览器 / WebView 自带的 getUserMedia 链路：
 * - 用 enumerateDevices 列出可选麦克风（设备名、deviceId）；
 * - 选中设备后通过 getUserMedia({ deviceId }) 采集；
 * - 开启 Chromium 内置的 AEC3 回声消除、噪声抑制和自动增益。
 */
import { t } from '@/i18n'

export interface MicDevice {
  id: string
  name: string
  description: string
  isDefault: boolean
}

export type MicListResult =
  | { status: 'ok'; devices: MicDevice[] }
  | {
      status: 'error'
      kind: 'unsupported' | 'failed'
      message: string
    }

export const MIC_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
}

export interface VoiceMicProcessing {
  echoCancellation: boolean
  noiseSuppression: boolean
}

export function browserMicSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.enumerateDevices === 'function' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function'
  )
}

function isVirtualDeviceId(deviceId: string): boolean {
  return deviceId === 'default' || deviceId === 'communications'
}

function normalizeLabel(label: string): string {
  return label
    .replace(/^(默认值|默认|通信|default|communications)\s*[-–—:：]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function audioInputsOf(devices: MediaDeviceInfo[]): MediaDeviceInfo[] {
  return devices.filter(
    (device) =>
      device.kind === 'audioinput' &&
      !!device.deviceId &&
      !isVirtualDeviceId(device.deviceId)
  )
}

export async function listBrowserMics(): Promise<MicListResult> {
  if (!browserMicSupported()) {
    return { status: 'error', kind: 'unsupported', message: '' }
  }
  try {
    const all = await navigator.mediaDevices.enumerateDevices()
    const inputs = audioInputsOf(all)
    const defaultEntry = all.find(
      (device) => device.kind === 'audioinput' && device.deviceId === 'default'
    )
    const defaultLabel = normalizeLabel(defaultEntry?.label ?? '')
    const devices: MicDevice[] = []
    const seen = new Set<string>()
    inputs.forEach((device, index) => {
      if (seen.has(device.deviceId)) return
      seen.add(device.deviceId)
      const label = device.label?.trim() ?? ''
      const name = label || `Microphone ${index + 1}`
      devices.push({
        id: device.deviceId,
        name,
        description: label,
        isDefault: !!defaultLabel && normalizeLabel(label) === defaultLabel,
      })
    })
    return { status: 'ok', devices }
  } catch (error) {
    return {
      status: 'error',
      kind: 'failed',
      message: error instanceof Error ? error.message : '',
    }
  }
}

/**
 * 按选中的浏览器 deviceId 打开麦克风；设备不存在/被拔掉时回退到系统默认设备。
 * 约束里固定开启回声消除、降噪和 AGC，交给浏览器 WebRTC APM 处理。
 */
export async function openVoiceMicrophone(
  deviceId: string,
  processing?: VoiceMicProcessing
): Promise<MediaStream> {
  if (!browserMicSupported()) {
    throw new Error(t('无法打开麦克风，请检查浏览器权限'))
  }
  const base: MediaTrackConstraints = {
    ...MIC_AUDIO_CONSTRAINTS,
    echoCancellation: processing?.echoCancellation ?? true,
    noiseSuppression: processing?.noiseSuppression ?? true,
  }
  if (!deviceId) {
    return await navigator.mediaDevices.getUserMedia({ audio: base })
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { ...base, deviceId: { exact: deviceId } },
    })
  } catch (error) {
    console.warn(
      '[voice] selected microphone unavailable, falling back to default:',
      error
    )
    return await navigator.mediaDevices.getUserMedia({ audio: base })
  }
}
