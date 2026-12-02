/**
 * 发送端独占视频轨：用 Processor → Generator 派生轨转发原始帧，隔离编码器回灌的采集约束。
 * 只有屏幕采集走帧隔离；摄像头与已停止的轨直接 clone
 */

/** 输出轨 → 它的采集输入轨与停止开关。 */
const inputs = new WeakMap<
  MediaStreamTrack,
  { track: MediaStreamTrack; abort: AbortController }
>()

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
