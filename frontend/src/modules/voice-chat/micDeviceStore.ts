/**
 * 语音麦克风：设备列表与当前选择的共享 store。
 *
 * 设备列表统一由浏览器 enumerateDevices 提供，选择存在 localStorage；
 * SFU 语音与 Piik 语音共用同一份选择，面板选完设备后会话模块订阅 selectedId
 * 变化，在语音进行中时无缝切换采集设备。回声消除 / 降噪开关也在这里，
 * 供两条语音链路读取。
 */
import { create } from 'zustand'
import {
  browserMicSupported,
  listBrowserMics,
  type MicDevice,
} from './native/voiceMic'
import { t } from '@/i18n'

const STORAGE_KEY = 'zviewer.voice.micDeviceId'
const ECHO_CANCELLATION_KEY = 'zviewer.voice.echoCancellation'
const NOISE_SUPPRESSION_KEY = 'zviewer.voice.noiseSuppression'

function readStoredDevice(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

function writeStoredDevice(deviceId: string): void {
  try {
    if (deviceId) window.localStorage.setItem(STORAGE_KEY, deviceId)
    else window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 隐私模式等写不进去的场景：本次会话内仍然生效
  }
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return fallback
    return raw !== 'false' && raw !== '0'
  } catch {
    return fallback
  }
}

function writeStoredBool(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, String(value))
  } catch {
    // 隐私模式等写不进去的场景：本次会话内仍然生效
  }
}

export interface MicDeviceState {
  /** 浏览器是否支持 enumerateDevices/getUserMedia（不支持时隐藏选择器） */
  supported: boolean
  devices: MicDevice[]
  /** 选中的设备 id；空串表示系统默认输入设备 */
  selectedId: string
  /** 是否开启浏览器/系统回声消除 */
  echoCancellation: boolean
  /** 是否开启浏览器/系统噪声抑制 */
  noiseSuppression: boolean
  loading: boolean
  loaded: boolean
  error: string
  refresh: () => Promise<void>
  select: (deviceId: string) => void
  setEchoCancellation: (enabled: boolean) => void
  setNoiseSuppression: (enabled: boolean) => void
}

let inflight: Promise<void> | null = null

export const useMicDeviceStore = create<MicDeviceState>((set, get) => ({
  supported: browserMicSupported(),
  devices: [],
  selectedId: readStoredDevice(),
  echoCancellation: readStoredBool(ECHO_CANCELLATION_KEY, true),
  noiseSuppression: readStoredBool(NOISE_SUPPRESSION_KEY, true),
  loading: false,
  loaded: false,
  error: '',
  refresh: () => {
    if (!get().supported) return Promise.resolve()
    if (inflight) return inflight
    set({ loading: true, error: '' })
    inflight = (async () => {
      const result = await listBrowserMics()
      if (result.status === 'ok') {
        const devices = result.devices
        let selectedId = get().selectedId
        if (selectedId && !devices.some((device) => device.id === selectedId)) {
          selectedId = ''
          writeStoredDevice('')
        }
        set({ devices, selectedId, loading: false, loaded: true, error: '' })
        return
      }
      const message =
        result.kind === 'unsupported'
          ? ''
          : result.message || t('无法获取麦克风列表')
      set({ loading: false, loaded: true, error: message })
    })().finally(() => {
      inflight = null
    })
    return inflight
  },
  select: (deviceId: string) => {
    const existsId =
      deviceId === '' || get().devices.some((device) => device.id === deviceId)
    const next = existsId ? deviceId : ''
    writeStoredDevice(next)
    set({ selectedId: next })
  },
  setEchoCancellation: (enabled: boolean) => {
    writeStoredBool(ECHO_CANCELLATION_KEY, enabled)
    set({ echoCancellation: enabled })
  },
  setNoiseSuppression: (enabled: boolean) => {
    writeStoredBool(NOISE_SUPPRESSION_KEY, enabled)
    set({ noiseSuppression: enabled })
  },
}))
