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
import { t } from '@/i18n'

/**
 * 带死线的 getDisplayMedia。
 *
 * 选择器本身归操作系统管：远程桌面、虚拟显示器、被别的采集器占着的时候，
 * 它可能既不返回也不报错，调用方就一直等在 await 上，按钮状态永远是"正在开播"。
 * 超时后立刻 reject，迟到的流入场即停，避免留下一条没人用的采集。
 */
export const DISPLAY_PICKER_DEADLINE_MS = 45_000

async function pickDisplayStream(
  options: DisplayMediaStreamOptions,
  deadlineMs = DISPLAY_PICKER_DEADLINE_MS
): Promise<MediaStream> {
  let expired = false
  return await new Promise<MediaStream>((resolve, reject) => {
    const timer = setTimeout(() => {
      expired = true
      reject(
        new Error(
          t('画面选择超时：系统选择器没有返回。请重试，或在桌面壳里改用原生采集')
        )
      )
    }, deadlineMs)
    navigator.mediaDevices.getDisplayMedia(options).then(
      (stream) => {
        clearTimeout(timer)
        if (expired) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        resolve(stream)
      },
      (error) => {
        clearTimeout(timer)
        if (!expired) reject(error)
      }
    )
  })
}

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
  // 系统选择器在远程桌面/部分 WebView2 环境里会长时间不返回，界面看起来像卡死。
  // 这里给死线：超时直接报错，把控制权还给界面；迟到的流就地停掉，不留幽灵采集。
  const stream = await pickDisplayStream(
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
