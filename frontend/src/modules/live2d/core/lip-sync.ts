// 语音口型：麦克风响度换算成张嘴幅度，只驱动嘴，不动眼、表情和歪头
// 整脸动捕优先（见 useLive2DPointer），这条通路只在没有摄像头脸时生效

/**
 * 噪声门：低于此响度闭嘴
 *
 * 电平口径与语音面板音量表一致（RMS × 4，已夹到 0~1），房间底噪约 0.02~0.06
 */
export const LIVE2D_VOICE_NOISE_GATE = 0.06

/**
 * 响度转张嘴幅度（0~1）
 *
 * 开根号：人耳响度感知是压缩的，嘴的张开量在画面上是线性的，直接线性映射会小声不张嘴、大声瞬间张满
 */
export function micLevelToMouth(level: number): number {
  if (!Number.isFinite(level) || level <= LIVE2D_VOICE_NOISE_GATE) return 0
  const span = 1 - LIVE2D_VOICE_NOISE_GATE
  const normalized = (level - LIVE2D_VOICE_NOISE_GATE) / span
  return Math.min(1, Math.sqrt(normalized))
}

/**
 * 口型变化小于该值不上报，静音段每帧在 0~0.01 抖动，全发只是白占上行
 * 停下后嘴保留上一次的值，超时由 TTL 释放回引擎
 */
export const LIVE2D_VOICE_EPSILON = 0.03

/**
 * 发声期间的保活间隔
 *
 * 只靠变了才发，拖长元音时响度几乎不动，连续 600ms 不发会让服务端 voiceAt 过期、行里不再带 m，对方看到嘴在句中合上
 * 静音（值 0）不保活
 */
export const LIVE2D_VOICE_KEEPALIVE_MS = 300
