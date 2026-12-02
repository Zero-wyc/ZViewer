/**
 * 房主侧采集与编码档位；不设视频码率上限，带宽交给浏览器拥塞控制。
 * 启动先按 maintain-resolution 编码 5 帧坐实尺寸，再切回用户档位。
 * setParameters 后必须回读比对，浏览器会静默改写帧率/降采样。
 * 音频上限取协商值与用户请求的较小值。
 * 无运行时 import，测试用 node --experimental-strip-types 直接加载
 */

/** 启动保护窗口：编码满这么多帧才允许切到用户档位。 */
export const STARTUP_VIDEO_ENCODED_FRAMES = 5

export const MIN_VIDEO_FRAMERATE = 1

/** 输出边界：按 H.264 Level 5.2 限制帧面积与宏块率，超宽屏高刷不被截断 */
export const VIDEO_CAPTURE_LIMITS = {
  maxWidth: 8192,
  maxHeight: 8192,
  maxPixels: 36_864 * 16 * 16,
  maxMacroblocksPerSecond: 2_073_600,
  maxFramerate: 240,
}

/** 屏幕声（系统音频）三档码率。 */
export const SCREEN_AUDIO_BITRATES = {
  saver: 64_000,
  music: 128_000,
  'very-high': 192_000,
} as const

export type ScreenAudioPreset = keyof typeof SCREEN_AUDIO_BITRATES

/** 音频发送上限：20ms 一包时 320kbps 仍在 1200 字节 MTU 内。 */
export const MAX_AUDIO_SEND_BITRATE = 320_000
const MIN_AUDIO_BITRATE = 6_000
const MAX_AUDIO_BITRATE = 510_000
export const DEFAULT_AUDIO_BITRATE = SCREEN_AUDIO_BITRATES.music

/** 分辨率尺寸；null 表示跟随采集源（native 档位）。 */
export interface QualityResolution {
  width: number
  height: number
}

/** 采集/编码档位：只描述尺寸与帧率，resolution=null 为 native */
export interface QualityProfile {
  resolution: QualityResolution | null
  maxFramerate: number
  degradationPreference: RTCDegradationPreference
  maxAudioBitrate: number
}

export const DEFAULT_QUALITY_PROFILE: QualityProfile = {
  resolution: { width: 1920, height: 1080 },
  maxFramerate: 30,
  degradationPreference: 'balanced',
  maxAudioBitrate: DEFAULT_AUDIO_BITRATE,
}

/** 从媒体设置拼档位；degradationPreference 缺省 balanced，用户显式选才覆盖 */
export function profileFromSettings(settings: {
  frameRate: number
  resolution: QualityResolution | null
  maxAudioBitrate?: number
  degradationPreference?: RTCDegradationPreference
}): QualityProfile {
  return {
    resolution: settings.resolution,
    maxFramerate: settings.frameRate,
    degradationPreference: settings.degradationPreference ?? 'balanced',
    maxAudioBitrate: screenAudioBitrate(settings.maxAudioBitrate),
  }
}

/** 给定尺寸的帧率上限；返回 0 表示该尺寸不允许 */
export function captureFramerateCeiling(
  size: QualityResolution,
  limits = VIDEO_CAPTURE_LIMITS
): number {
  const validShape =
    Number.isInteger(size.width) &&
    Number.isInteger(size.height) &&
    size.width >= 4 &&
    size.height >= 4 &&
    size.width % 2 === 0 &&
    size.height % 2 === 0 &&
    size.width <= limits.maxWidth &&
    size.height <= limits.maxHeight &&
    size.width * size.height <= limits.maxPixels
  if (!validShape) return 0
  const macroblocks = Math.ceil(size.width / 16) * Math.ceil(size.height / 16)
  if (macroblocks * 256 > limits.maxPixels) return 0
  return Math.floor(
    Math.min(limits.maxFramerate, limits.maxMacroblocksPerSecond / macroblocks)
  )
}

/** 档位是否被当前实现接受（越界的档位直接拒绝，不做静默钳制）。 */
export function supportsCaptureProfile(
  profile: QualityProfile,
  limits = VIDEO_CAPTURE_LIMITS
): boolean {
  const integerFramerate = Number.isInteger(profile.maxFramerate)
  const framerate = integerFramerate
    ? Number.isInteger(profile.maxFramerate) &&
      profile.maxFramerate >= MIN_VIDEO_FRAMERATE &&
      (profile.resolution
        ? profile.maxFramerate <=
          captureFramerateCeiling(profile.resolution, limits)
        : profile.maxFramerate <= limits.maxFramerate)
    : false
  return (
    framerate &&
    screenAudioBitrate(profile.maxAudioBitrate) <= MAX_AUDIO_SEND_BITRATE
  )
}

/** 采集约束：宽高用 max 上限语义，native 档位不下发宽高 */
export function captureConstraints(
  profile: QualityProfile
): MediaTrackConstraints {
  const constraints: MediaTrackConstraints = {
    frameRate: { ideal: profile.maxFramerate, max: profile.maxFramerate },
  }
  if (profile.resolution) {
    constraints.width = { max: profile.resolution.width }
    constraints.height = { max: profile.resolution.height }
  }
  return constraints
}

/** 启动阶段的档位：强制 `maintain-resolution`，先把尺寸坐实。 */
export function startupVideoProfile(profile: QualityProfile): QualityProfile {
  return profile.degradationPreference === 'maintain-resolution'
    ? profile
    : { ...profile, degradationPreference: 'maintain-resolution' }
}

/** 是否需要启动保护。 */
export function needsStartupVideoProfile(profile: QualityProfile): boolean {
  return profile.degradationPreference !== 'maintain-resolution'
}

/** 缺省音频码率：不在此钳制，上限由 audioSenderCeiling 按协商结果决定 */
export function screenAudioBitrate(bitrate: number | undefined): number {
  return bitrate ?? DEFAULT_AUDIO_BITRATE
}

export function qualityResolutionEqual(
  left: QualityResolution | null,
  right: QualityResolution | null
): boolean {
  if (left === null || right === null) return left === right
  return left.width === right.width && left.height === right.height
}

/** 帧率变更也算采集变更：采集阶段 frameRate:{max} 是硬上限，只改编码器调不上去 */
export function qualityNeedsCaptureUpdate(
  previous: QualityProfile | null,
  next: QualityProfile
): boolean {
  if (previous === null) return true
  return (
    previous.maxFramerate !== next.maxFramerate ||
    !qualityResolutionEqual(previous.resolution, next.resolution)
  )
}

export function videoQualitySettingsEqual(
  left: QualityProfile,
  right: QualityProfile
): boolean {
  return (
    qualityResolutionEqual(left.resolution, right.resolution) &&
    left.maxFramerate === right.maxFramerate &&
    left.degradationPreference === right.degradationPreference
  )
}

export function audioQualitySettingsEqual(
  left: QualityProfile,
  right: QualityProfile
): boolean {
  return (
    screenAudioBitrate(left.maxAudioBitrate) ===
    screenAudioBitrate(right.maxAudioBitrate)
  )
}

export function qualitySettingsEqual(
  left: QualityProfile,
  right: QualityProfile
): boolean {
  return (
    videoQualitySettingsEqual(left, right) &&
    audioQualitySettingsEqual(left, right)
  )
}

/** `setParameters` 的回读结果。`mismatches` 非空即浏览器改写了参数。 */
export interface VideoSenderParameterValues {
  maxFramerate: number | null
  scaleResolutionDownBy: number | null
  degradationPreference: RTCDegradationPreference | null
  scalabilityMode: string | null
}

export interface VideoSenderParameterReadback {
  requested: VideoSenderParameterValues
  applied: VideoSenderParameterValues
  mismatches: Array<keyof VideoSenderParameterValues>
}

export interface AudioSenderParameterReadback {
  requestedMaxBitrate: number
  appliedMaxBitrate: number | null
  mismatch: boolean
}

/** 降采样倍数：按源尺寸与档位上限比值，源小于档位时保持 1 */
export function requestedScaleResolutionDownBy(
  sender: RTCRtpSender,
  profile: QualityProfile
): number {
  if (!profile.resolution) return 1
  const settings = sender.track?.getSettings?.()
  if (!settings?.width || !settings.height) return 1
  return Math.max(
    1,
    settings.width / profile.resolution.width,
    settings.height / profile.resolution.height
  )
}

function readVideoSenderParameters(
  parameters: RTCRtpSendParameters,
  includeAppliedScalabilityMode: boolean,
  encodingIndex = 0
): VideoSenderParameterValues {
  const encoding = parameters.encodings[encodingIndex]
  const scalabilityMode = (
    encoding as
      (RTCRtpEncodingParameters & { scalabilityMode?: unknown }) | undefined
  )?.scalabilityMode
  return {
    maxFramerate: encoding?.maxFramerate ?? null,
    scaleResolutionDownBy: encoding?.scaleResolutionDownBy ?? null,
    degradationPreference: parameters.degradationPreference ?? null,
    scalabilityMode:
      includeAppliedScalabilityMode &&
      parameters.encodings.length === 1 &&
      typeof scalabilityMode === 'string' &&
      /^[A-Za-z0-9_-]{1,32}$/.test(scalabilityMode)
        ? scalabilityMode
        : null,
  }
}

function sameParameter(
  key: keyof VideoSenderParameterValues,
  requested: number | string | null,
  applied: number | string | null
): boolean {
  if (key === 'scalabilityMode' && requested === null) return true
  if (typeof requested === 'number' && typeof applied === 'number') {
    return key === 'scaleResolutionDownBy'
      ? Math.abs(requested - applied) < 0.01
      : requested === applied
  }
  return requested === applied
}

export function senderParameterReadback(
  requested: VideoSenderParameterValues,
  applied: VideoSenderParameterValues
): VideoSenderParameterReadback {
  const keys = Object.keys(requested) as Array<keyof VideoSenderParameterValues>
  const mismatches = keys.filter(
    (key) => !sameParameter(key, requested[key], applied[key])
  )
  return { requested, applied, mismatches }
}

/**
 * 下发视频帧率/降采样并回读；显式删掉 maxBitrate，避免复用 sender 时钉住旧上限。
 * 用 encodings.length - 1 定位全尺寸编码层
 */
export async function configureVideoSender(
  sender: RTCRtpSender,
  profile: QualityProfile,
  carrierScale?: number
): Promise<VideoSenderParameterReadback> {
  const parameters = sender.getParameters()
  if (parameters.encodings.length === 0) {
    parameters.encodings = [{}]
  }
  const encodingIndex = parameters.encodings.length - 1
  const encoding = parameters.encodings[encodingIndex]!
  delete encoding.maxBitrate
  if (carrierScale === undefined) {
    encoding.maxFramerate = profile.maxFramerate
  } else {
    delete encoding.maxFramerate
  }
  if (parameters.encodings.length === 1) {
    encoding.scaleResolutionDownBy =
      carrierScale ?? requestedScaleResolutionDownBy(sender, profile)
  }
  parameters.degradationPreference =
    carrierScale === undefined
      ? profile.degradationPreference
      : 'maintain-framerate'

  const requested = readVideoSenderParameters(parameters, false, encodingIndex)
  await sender.setParameters(parameters)
  const applied = readVideoSenderParameters(
    sender.getParameters(),
    true,
    encodingIndex
  )
  return senderParameterReadback(requested, applied)
}

/** 音频 sender 上限取用户请求、实现上限、协商 Opus 上限三者最小；缺省按 libwebrtc 规则推算 */
export function audioSenderCeiling(
  current: RTCRtpSendParameters,
  requestedMaxBitrate: number
): number {
  let ceiling = Math.min(requestedMaxBitrate, MAX_AUDIO_SEND_BITRATE)
  for (const codec of current.codecs ?? []) {
    if (codec.mimeType.toLowerCase() !== 'audio/opus') continue
    let receiveLimit: number | undefined
    let playbackRate = 48_000
    let channels = 1
    for (const parameter of (codec.sdpFmtpLine ?? '').split(';')) {
      const [name, value] = parameter.trim().split('=')
      const key = name?.trim().toLowerCase()
      const number = Number(value)
      if (key === 'stereo') channels = value?.trim() === '1' ? 2 : 1
      if (
        key === 'maxplaybackrate' &&
        Number.isInteger(number) &&
        number >= 8_000 &&
        number <= 48_000
      ) {
        playbackRate = number
      }
      if (
        key === 'maxaveragebitrate' &&
        Number.isInteger(number) &&
        number >= MIN_AUDIO_BITRATE &&
        number <= MAX_AUDIO_BITRATE
      ) {
        receiveLimit = Math.min(receiveLimit ?? MAX_AUDIO_BITRATE, number)
      }
    }
    const defaultBitrate =
      (playbackRate <= 8_000
        ? 12_000
        : playbackRate <= 16_000
          ? 20_000
          : 32_000) * channels
    ceiling = Math.min(ceiling, receiveLimit ?? defaultBitrate)
  }
  return ceiling
}

/** 给音频 sender 下发码率上限并回读。 */
export async function configureAudioSender(
  sender: RTCRtpSender,
  requestedMaxBitrate: number
): Promise<AudioSenderParameterReadback> {
  const current = sender.getParameters()
  const parameters: RTCRtpSendParameters = {
    ...current,
    encodings: current.encodings.map((encoding) => ({ ...encoding })),
  }
  if (parameters.encodings.length === 0) {
    parameters.encodings = [{}]
  }
  parameters.encodings[0]!.maxBitrate = audioSenderCeiling(
    current,
    requestedMaxBitrate
  )
  await sender.setParameters(parameters)
  const appliedMaxBitrate =
    sender.getParameters().encodings[0]?.maxBitrate ?? null
  return {
    requestedMaxBitrate,
    appliedMaxBitrate,
    mismatch: appliedMaxBitrate !== requestedMaxBitrate,
  }
}
