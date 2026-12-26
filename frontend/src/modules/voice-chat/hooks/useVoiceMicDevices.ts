import { useEffect } from 'react'
import { useMicDeviceStore } from '../micDeviceStore'

/** 语音面板里的麦克风选择器状态：设备列表来自浏览器 enumerateDevices。 */
export function useVoiceMicDevices() {
  const supported = useMicDeviceStore((state) => state.supported)
  const devices = useMicDeviceStore((state) => state.devices)
  const selectedId = useMicDeviceStore((state) => state.selectedId)
  const echoCancellation = useMicDeviceStore((state) => state.echoCancellation)
  const noiseSuppression = useMicDeviceStore((state) => state.noiseSuppression)
  const loading = useMicDeviceStore((state) => state.loading)
  const loaded = useMicDeviceStore((state) => state.loaded)
  const error = useMicDeviceStore((state) => state.error)
  const refresh = useMicDeviceStore((state) => state.refresh)
  const select = useMicDeviceStore((state) => state.select)
  const setEchoCancellation = useMicDeviceStore(
    (state) => state.setEchoCancellation
  )
  const setNoiseSuppression = useMicDeviceStore(
    (state) => state.setNoiseSuppression
  )

  useEffect(() => {
    if (!supported) return undefined
    if (!loaded && !loading) void refresh()
    const mediaDevices = navigator.mediaDevices
    if (!mediaDevices?.addEventListener) return undefined
    const onDeviceChange = () => void refresh()
    mediaDevices.addEventListener('devicechange', onDeviceChange)
    return () => {
      mediaDevices.removeEventListener('devicechange', onDeviceChange)
    }
  }, [supported, loaded, loading, refresh])

  return {
    supported,
    devices,
    selectedId,
    echoCancellation,
    noiseSuppression,
    loading,
    loaded,
    error,
    refresh,
    select,
    setEchoCancellation,
    setNoiseSuppression,
  }
}
