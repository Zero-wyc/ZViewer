/**
 * 摄像头采集约束与设备枚举。
 * 宽高用 ideal、resizeMode 为 exact 'none'，缩放交给 scaleResolutionDownBy；
 * 摄像头没有 displaySurface，发送端不做帧隔离。
 * 无运行时 import，测试用 node --experimental-strip-types 直接加载
 */

/** 一台可选采集设备；未授权时 label 为空串，UI 需自行占位 */
export interface CaptureDevice {
  id: string
  label: string
}

/** 摄像头独有的约束字段（尚未进 TS 标准库）。 */
type CameraConstraints = MediaTrackConstraints & {
  resizeMode?: ConstrainDOMString
}

/** 摄像头采集尺寸档位：`null` 表示不约束，交给驱动自己决定。 */
export interface CameraSize {
  width: number
  height: number
}

/** 只约束画面格式；换档位不能带 deviceId/facingMode，否则等于换设备 */
export function cameraTrackConstraints(
  size: CameraSize | null,
  maxFramerate: number
): CameraConstraints {
  return {
    resizeMode: { exact: 'none' },
    ...(size
      ? { width: { ideal: size.width }, height: { ideal: size.height } }
      : {}),
    frameRate: { ideal: maxFramerate, max: maxFramerate },
  }
}

/** 摄像头采集约束；deviceId 为空时按 facingMode: environment 取后置 */
export function cameraCaptureConstraints(
  size: CameraSize | null,
  maxFramerate: number,
  deviceId = ''
): CameraConstraints {
  return {
    ...(deviceId
      ? { deviceId: { exact: deviceId } }
      : { facingMode: { ideal: 'environment' } }),
    ...cameraTrackConstraints(size, maxFramerate),
  }
}

/** 去掉 resizeMode 的降级约束：Safari/Firefox 可能对 exact 'none' 直接 Overconstrained */
export function cameraFallbackConstraints(
  constraints: CameraConstraints
): MediaTrackConstraints {
  const { resizeMode: _resizeMode, ...rest } = constraints
  void _resizeMode
  return rest
}

/** 枚举摄像头；未授权时 label 为空串，界面需自己占位 */
export async function browserCameras(): Promise<CaptureDevice[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return []
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices
    .filter(
      (device) =>
        device.kind === 'videoinput' &&
        device.deviceId &&
        device.deviceId !== 'default' &&
        device.deviceId !== 'communications'
    )
    .map((device) => ({ id: device.deviceId, label: device.label }))
}
