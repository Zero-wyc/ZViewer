/**
 * 发送端独占视频轨：用 Processor → Generator 派生轨转发原始帧，隔离编码器回灌的采集约束。
 * 只有屏幕采集走帧隔离；摄像头与已停止的轨直接 clone
 */

type FrameTrack = MediaStreamTrack & { writable: WritableStream<VideoFrame> }

interface FrameAPIs {
  MediaStreamTrackProcessor?: new (options: {
    track: MediaStreamTrack
    maxBufferSize: number
  }) => { readable: ReadableStream<VideoFrame> }
  MediaStreamTrackGenerator?: new (options: { kind: 'video' }) => FrameTrack
}

/** 输出轨 → 它的采集输入轨与停止开关。 */
const inputs = new WeakMap<
  MediaStreamTrack,
  { track: MediaStreamTrack; abort: AbortController }
>()

/** 派生发送端视频轨：仅屏幕采集走帧隔离，摄像头直接 clone */
export function cloneSenderVideoTrack(
  source: MediaStreamTrack,
  onEnded: (track: MediaStreamTrack) => void
): MediaStreamTrack {
  const input = source.clone()
  input.contentHint = source.contentHint || 'motion'
  input.enabled = source.enabled
  const {
    MediaStreamTrackProcessor: Processor,
    MediaStreamTrackGenerator: Generator,
  } = globalThis as typeof globalThis & FrameAPIs
  if (
    !Processor ||
    !Generator ||
    !source.getSettings().displaySurface ||
    input.readyState !== 'live'
  ) {
    return input
  }

  let output: FrameTrack | undefined
  let readable: ReadableStream<VideoFrame> | undefined
  try {
    output = new Generator({ kind: 'video' })
    readable = new Processor({ track: input, maxBufferSize: 1 }).readable
  } catch {
    output?.stop()
    return input
  }

  const abort = new AbortController()
  const track = output
  const frames = readable
  // 输入轨必须保持 enabled：帧隔离靠 Processor 拉帧，轨道被 disable 就没帧了
  input.enabled = true
  track.contentHint = input.contentHint
  track.enabled = source.enabled
  inputs.set(track, { track: input, abort })
  void applySenderCaptureConstraints(track, input.getConstraints())
    .then(() => frames.pipeTo(track.writable, { signal: abort.signal }))
    .catch(() => undefined)
    .finally(() => {
      inputs.delete(track)
      void frames.cancel().catch(() => undefined)
      input.stop()
      track.stop()
      if (!abort.signal.aborted) onEnded(track)
    })
  return track
}

/** 取回输出轨背后的采集输入轨（约束要作用在它上面）。 */
export function senderCaptureTrack(track: MediaStreamTrack): MediaStreamTrack {
  return inputs.get(track)?.track ?? track
}

/** 应用采集约束：透传到输入轨，并补 min:1 避免静态画面停帧 */
export function applySenderCaptureConstraints(
  track: MediaStreamTrack,
  constraints: MediaTrackConstraints
): Promise<void> {
  const input = inputs.get(track)?.track
  if (!input) return track.applyConstraints(constraints)
  const rate = constraints.frameRate
  const range: ConstrainDoubleRange =
    typeof rate === 'number'
      ? { ideal: rate }
      : rate && typeof rate === 'object'
        ? { ...rate }
        : {}
  return input.applyConstraints({
    ...constraints,
    frameRate: { ...range, min: 1 },
  })
}

/** 彻底停止一条发送端视频轨（连同它的输入轨与泵）。 */
export function stopSenderVideoTrack(track: MediaStreamTrack | null): void {
  if (!track) return
  const input = inputs.get(track)
  input?.abort.abort()
  input?.track.stop()
  track.stop()
}
