/**
 * 屏幕采集：宽高只下发 max 上限，系统声不做语音处理，contentHint=motion 保帧率。
 * 摄像头采集没有系统声与 displaySurface；设备被占用时原样抛错供界面提示
 */
import {
  applySenderCaptureConstraints,
  senderCaptureTrack,
} from './sender-track'
import { displayMediaOptions } from './capture-options'
import {
  cameraCaptureConstraints,
  cameraFallbackConstraints,
  cameraTrackConstraints,
} from './capture-devices'
import {
  captureConstraints,
  supportsCaptureProfile,
  type QualityProfile,
} from './quality'

/** 屏幕 / 窗口 / 标签页采集。无视频轨时抛错，不留半条流。 */
export async function captureDisplay(
  profile: QualityProfile,
  options: { systemAudio?: boolean } = {}
): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('getDisplayMedia unavailable')
  }
  if (!supportsCaptureProfile(profile)) {
    throw new Error('unsupported capture profile')
  }
  const stream = await navigator.mediaDevices.getDisplayMedia(
    displayMediaOptions(
      captureConstraints(profile),
      options.systemAudio ?? true
    )
  )
  const videoTrack = stream.getVideoTracks()[0]
  if (!videoTrack) {
    stream.getTracks().forEach((track) => track.stop())
    throw new Error('display capture produced no video track')
  }
  videoTrack.contentHint = 'motion'
  for (const audioTrack of stream.getAudioTracks()) {
    audioTrack.contentHint = 'music'
  }
  return stream
}

/** 摄像头采集：无系统声与帧隔离；设备占用错误原样抛给调用方 */
export async function captureCamera(
  profile: QualityProfile,
  options: { deviceId?: string } = {}
): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('getUserMedia unavailable')
  }
  if (!supportsCaptureProfile(profile)) {
    throw new Error('unsupported capture profile')
  }
  const primary = cameraCaptureConstraints(
    profile.resolution,
    profile.maxFramerate,
    options.deviceId ?? ''
  )
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: primary,
    })
  } catch (error) {
    // 非 Chromium 对 resizeMode: exact 'none' 可能判过约束，去掉再试
    if (
      error instanceof Error &&
      (error.name === 'OverconstrainedError' || error.name === 'TypeError')
    ) {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: cameraFallbackConstraints(primary),
      })
    } else {
      throw error
    }
  }
  const videoTrack = stream.getVideoTracks()[0]
  if (!videoTrack || videoTrack.readyState === 'ended') {
    stream.getTracks().forEach((track) => track.stop())
    throw new Error('camera produced no live video track')
  }
  videoTrack.contentHint = 'motion'
  return stream
}

/**
 * 只在采集轨上应用档位约束：判断设备看输入轨，下发约束走发送端轨（内部透传并补 min:1）。
 * 屏幕用上限语义、摄像头用理想尺寸，按 displaySurface 分流
 */
export async function applyVideoCaptureProfile(
  track: MediaStreamTrack,
  profile: QualityProfile
): Promise<void> {
  const capture = senderCaptureTrack(track)
  const capabilities = capture.getCapabilities?.()
  const ownsConstraints =
    !capabilities ||
    'width' in capabilities ||
    'height' in capabilities ||
    'frameRate' in capabilities
  if (!ownsConstraints) return
  const constraints = capture.getSettings?.().displaySurface
    ? captureConstraints(profile)
    : cameraTrackConstraints(profile.resolution, profile.maxFramerate)
  await applySenderCaptureConstraints(track, constraints)
}

/** 暂停/恢复一条流的全部轨道（不改分辨率，只关开关）。 */
export function setMediaPaused(stream: MediaStream, paused: boolean): boolean {
  const tracks = stream.getTracks()
  if (tracks.length === 0) return false
  for (const track of tracks) {
    track.enabled = !paused
  }
  return true
}
