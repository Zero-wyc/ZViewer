/** 采集侧实测帧率：clone track 计数帧，不重新编码；与 outbound-rtp 发送帧率区分，用于定位瓶颈 */

interface FrameProcessor {
  readable: ReadableStream<{ close(): void }>
}

export interface CaptureFrameMeter {
  /** 返回最近一次采样的实测帧率；尚无采样数据时返回 undefined */
  sample(): number | undefined
  stop(): void
}

export function createCaptureFrameMeter(
  track: MediaStreamTrack
): CaptureFrameMeter | undefined {
  const Processor = (
    globalThis as unknown as {
      MediaStreamTrackProcessor?: new (options: {
        track: MediaStreamTrack
      }) => FrameProcessor
    }
  ).MediaStreamTrackProcessor
  // 不支持 MediaStreamTrackProcessor 时静默降级
  if (!Processor) return undefined

  const clone = track.clone()
  let reader: ReadableStreamDefaultReader<{ close(): void }>
  try {
    reader = new Processor({ track: clone }).readable.getReader()
  } catch {
    clone.stop()
    return undefined
  }

  let active = true
  let frames = 0
  let lastFrames = 0
  let sampled = false
  let rate = 0
  let lastTime = performance.now()

  const stop = () => {
    if (!active) return
    active = false
    clone.stop()
    void reader.cancel().catch(() => {})
  }

  void (async () => {
    try {
      while (active) {
        const result = await reader.read()
        if (result.done) break
        try {
          if (active) frames++
        } finally {
          result.value.close()
        }
      }
    } catch {
      /* 帧率计异常不影响采集 */
    } finally {
      stop()
    }
  })()

  return {
    sample() {
      const now = performance.now()
      const elapsed = now - lastTime
      if (!active) return undefined
      if (elapsed >= 500) {
        rate = Math.round(((frames - lastFrames) * 10000) / elapsed) / 10
        lastFrames = frames
        lastTime = now
        sampled = true
      }
      return sampled ? rate : undefined
    },
    stop,
  }
}
