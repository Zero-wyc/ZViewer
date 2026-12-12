/**
 * 发布用的视频编码器选择。
 *
 * 这里的可选值受服务端约束：自建 SFU 的转发层只认 H.264、VP8 与 AV1
 * （按 codec 选 payloader，见 backend-go/internal/piik/media/forwarding/encoded_source.go），
 * 其它编码会被 `media` 校验直接拒收，所以不列进选项。
 *
 * 「自动」只在 H.264 与 VP8 之间选 H.264：浏览器有硬件 H.264 编码器时走硬件，
 * 没有也是软件 H.264——同码率下比 VP8 省 CPU、文字边缘更干净。AV1 不参与自动：
 * 服务端每条发布只转发一路编码，选了 AV1 就等于要求所有观众都能解 AV1，
 * 所以只做手动档。硬件是否存在只能问 WebCodecs，故探测是异步的，结果按选项缓存。
 */
import type { CaptureEncoder } from './capture-prefs.ts'

/** 服务端认得的视频编码，与 `capture-prefs.ts` 的选项一一对应（auto 不在其中）。 */
export type VideoCodec = 'h264' | 'vp8' | 'av1'

export interface EncoderChoice {
  codec: VideoCodec
  /** 是否确认走硬件编码：只用于日志与界面说明，不影响协商结果。 */
  hardware: boolean
}

/** 硬件探测用的编码串：H.264 baseline，level 3.1（1080p 的常见起点）。 */
const H264_WEBCODECS = 'avc1.42E01E'
/** AV1 Main profile、level 4.0、8-bit：1080p60 的常见起点。 */
const AV1_WEBCODECS = 'av01.0.08M.08'

async function hardwareEncodeSupported(codec: string): Promise<boolean> {
  // Firefox 目前没有 WebCodecs 的 VideoEncoder：当作「没有硬件」，
  // 仍然发 H.264，让浏览器自己决定软编。
  const Encoder = (globalThis as { VideoEncoder?: typeof VideoEncoder })
    .VideoEncoder
  if (!Encoder || typeof Encoder.isConfigSupported !== 'function') return false
  try {
    const support = await Encoder.isConfigSupported({
      codec,
      width: 1920,
      height: 1080,
      bitrate: 8_000_000,
      framerate: 60,
      // 只有 Chromium 认这个字段；旧实现会忽略，忽略时结果不可信但无害。
      hardwareAcceleration: 'prefer-hardware',
    })
    return support.supported === true
  } catch {
    return false
  }
}

const cache = new Map<CaptureEncoder, Promise<EncoderChoice>>()

/** 把用户选项解析成发布用的编码；同一次会话里反复调用只探测一次。 */
export function resolveEncoderChoice(
  encoder: CaptureEncoder
): Promise<EncoderChoice> {
  const cached = cache.get(encoder)
  if (cached) return cached
  const pending = (async (): Promise<EncoderChoice> => {
    if (encoder === 'vp8') return { codec: 'vp8', hardware: false }
    if (encoder === 'av1') {
      // 显式选 AV1 就发 AV1：浏览器没有 AV1 编码器时由 endpoint 的
      // `preferVideoCodec` 统一退回 VP8，不会出现「声明 AV1、实际发 VP8」。
      return {
        codec: 'av1',
        hardware: await hardwareEncodeSupported(AV1_WEBCODECS),
      }
    }
    // h264 与 auto 的编码结果相同，差别只在 auto 多探一次硬件。
    return {
      codec: 'h264',
      hardware:
        encoder === 'auto'
          ? await hardwareEncodeSupported(H264_WEBCODECS)
          : false,
    }
  })()
  cache.set(encoder, pending)
  return pending
}
