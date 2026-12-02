/**
 * 编码器运行时健康判定与自动降档：开播预检只选 codec，真实内容才决定是否降档。
 * 每 2 秒采 framesEncoded，头几个窗口实测不达标就降一档；不换 codec（换要重协商）。
 * 降到 720p30 仍追不上才说明机器不适合共享
 */
import type { QualityProfile } from './quality'
import type { QualityLimitationReason } from './stats'

/** 判定的最小窗口：低于一秒的采样抖动太大，判不出稳态。 */
export const ENCODER_HEALTH_WINDOW_MS = 1_000

/** 连续多少个窗口不达标才降档（2 个 ≈ 4 秒，压住开局的编码器预热抖动）。 */
export const ENCODER_STARVED_WINDOWS = 2

/** 每个代际最多自动降几档（防止一路降到 720p15）。 */
export const MAX_AUTO_DOWNGRADES = 1

export interface EncoderHealthSample {
  /** 换流会让计数器归零，必须先比对 id。 */
  outboundId: string | null
  sourceId: string | null
  timestamp: number
  framesEncoded: number | null
  /** 采集侧实际出帧数（`media-source.frames`）；屏幕采集拿不到时为 null。 */
  sourceFrames: number | null
  limitation: QualityLimitationReason | null
}

/** 窗口内是否跟上目标帧率；null 表示数据不足，调用方不计数 */
export function encoderSustainsTarget(
  baseline: EncoderHealthSample,
  current: EncoderHealthSample,
  targetFrameRate: number
): boolean | null {
  // 换流/换源：计数器归零，这一窗口没有意义
  if (
    baseline.outboundId !== current.outboundId ||
    (baseline.sourceId !== null &&
      current.sourceId !== null &&
      baseline.sourceId !== current.sourceId) ||
    current.timestamp <= baseline.timestamp
  ) {
    return false
  }
  // CPU 受限是硬证据：此时浏览器已经明确说「编不动了」，不必等帧数
  if (current.limitation === 'cpu') return false

  const elapsedMs = current.timestamp - baseline.timestamp
  if (elapsedMs < ENCODER_HEALTH_WINDOW_MS) return null

  const expectedFrames = (targetFrameRate * elapsedMs) / 1000
  // 容差约为一个轮询周期的帧数，抵消采样对齐误差
  const slack = Math.max(
    1,
    Math.ceil((targetFrameRate * elapsedMs) / 1000 / 10)
  )

  const encoded =
    baseline.framesEncoded !== null && current.framesEncoded !== null
      ? current.framesEncoded - baseline.framesEncoded
      : null
  if (encoded === null || encoded < 0) return null

  const source =
    baseline.sourceFrames !== null && current.sourceFrames !== null
      ? current.sourceFrames - baseline.sourceFrames
      : null

  // 真实屏幕静止时采集本就少帧，不能据此降档（不同于合成画布探针）
  if (source !== null && source >= 0) {
    if (source + slack < expectedFrames * 0.9) return true
    return (
      encoded + slack >= expectedFrames * 0.9 && encoded + slack >= source * 0.9
    )
  }

  // 拿不到采集帧数（部分平台没有 media-source）：只能比目标帧率
  return encoded + slack >= expectedFrames * 0.9
}

/** 分辨率阶梯（宽高，降序）。`null`（native）当作最高档。 */
const RESOLUTION_LADDER: Array<{ width: number; height: number }> = [
  { width: 3840, height: 2160 },
  { width: 2560, height: 1440 },
  { width: 1920, height: 1080 },
  { width: 1280, height: 720 },
]

/**
 * 下一档先降帧率再降分辨率（保文字清晰）；不动码率，编不动是 CPU 问题。
 * 60/45 直接降到 30，跳过中间档
 */
export function nextLowerProfile(
  profile: QualityProfile
): QualityProfile | null {
  // 60/45 → 30，一步到位
  if (profile.maxFramerate > 30) {
    return { ...profile, maxFramerate: 30 }
  }

  const current = profile.resolution
  const lower = current
    ? (RESOLUTION_LADDER.find((item) => item.width < current.width) ?? null)
    : (RESOLUTION_LADDER[RESOLUTION_LADDER.length - 1] ?? null)
  if (!lower) return null
  return { ...profile, resolution: lower }
}
