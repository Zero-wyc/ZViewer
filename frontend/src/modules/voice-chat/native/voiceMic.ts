/**
 * 语音麦克风统一走 WebView/浏览器自带的 getUserMedia 链路：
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

/** null=还没探测过，true=支持 echoCancellation:'all'，false=回退普通 true/false */
let echoAllSupported: boolean | null = null

function buildMicAudioConstraints(
  deviceId: string,
  processing: VoiceMicProcessing | undefined,
  useEchoAll: boolean
): MediaTrackConstraints {
  const echoEnabled = processing?.echoCancellation ?? true
  const echoCancellation: boolean | 'all' = echoEnabled
    ? useEchoAll
      ? 'all'
      : true
    : false
  const constraints = {
    ...MIC_AUDIO_CONSTRAINTS,
    // Chromium 141+ 支持 'all'（全系统回放作为 AEC 参考），旧 DOM 类型里只有 boolean。
    echoCancellation: echoCancellation as unknown as boolean,
    noiseSuppression: processing?.noiseSuppression ?? true,
  } as MediaTrackConstraints
  if (deviceId) constraints.deviceId = { exact: deviceId }
  return constraints
}

async function openMicWithDeviceFallback(
  deviceId: string,
  processing: VoiceMicProcessing | undefined,
  useEchoAll: boolean
): Promise<MediaStream> {
  const audio = buildMicAudioConstraints(deviceId, processing, useEchoAll)
  if (!deviceId) {
    return await navigator.mediaDevices.getUserMedia({ audio })
  }
  try {
    return await navigator.mediaDevices.getUserMedia({ audio })
  } catch (error) {
    console.warn(
      '[voice] selected microphone unavailable, falling back to default:',
      error
    )
    const fallbackAudio: MediaTrackConstraints = { ...audio }
    delete fallbackAudio.deviceId
    return await navigator.mediaDevices.getUserMedia({ audio: fallbackAudio })
  }
}

function isMicPermissionError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name
  return (
    name === 'NotAllowedError' ||
    name === 'SecurityError' ||
    name === 'PermissionDeniedError'
  )
}

/**
 * 按选中的浏览器 deviceId 打开麦克风；设备不存在/被拔掉时回退到系统默认设备。
 * 开启回声消除时优先请求 echoCancellation:'all'（Chromium 141+ 用全系统回放作
 * AEC 参考，能消其他应用的声音）；浏览器不支持/拒绝时回退为原来的 true/false。
 */
export async function openVoiceMicrophone(
  deviceId: string,
  processing?: VoiceMicProcessing
): Promise<MediaStream> {
  if (!browserMicSupported()) {
    throw new Error(t('无法打开麦克风，请检查浏览器权限'))
  }
  const wantEchoAll =
    (processing?.echoCancellation ?? true) && echoAllSupported !== false
  if (wantEchoAll) {
    try {
      const stream = await openMicWithDeviceFallback(deviceId, processing, true)
      const track = stream.getAudioTracks()[0]
      const settings = track?.getSettings?.() as
        Record<string, unknown> | undefined
      const applied = settings?.echoCancellation
      if (applied === 'all') {
        echoAllSupported = true
      } else if (applied === true || applied === false) {
        // 旧浏览器把字符串静默转成 true：效果等同原方案，后续不再重复探测。
        echoAllSupported = false
      }
      return stream
    } catch (error) {
      if (isMicPermissionError(error)) throw error
      console.warn(
        '[voice] echoCancellation "all" unavailable, falling back to boolean:',
        error
      )
      echoAllSupported = false
    }
  }
  return await openMicWithDeviceFallback(deviceId, processing, false)
}
