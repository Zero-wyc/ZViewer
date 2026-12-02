/**
 * 采集/音频输入约束：系统声与音乐输入不做语音处理，否则会被当成噪声磨掉。
 * 纯数据拼装，无运行时 import，测试用 node --experimental-strip-types 直接加载
 */

/** 浏览器独有的 displayMedia 声音提示（TS 标准库还没收录）。 */
export type DisplayMediaAudioHints = DisplayMediaStreamOptions & {
  systemAudio?: 'include' | 'exclude'
  windowAudio?: 'exclude' | 'window' | 'system'
}

/** 浏览器独有的音频约束（voiceIsolation 尚未进 TS 标准库）。 */
export type BrowserAudioConstraints = MediaTrackConstraints & {
  voiceIsolation?: ConstrainBoolean
}

/** 音频输入约束。`voiceProcessing=false` 用于系统声与音乐输入。 */
export function audioInputConstraints(
  voiceProcessing: boolean
): BrowserAudioConstraints {
  return {
    echoCancellation: voiceProcessing,
    noiseSuppression: voiceProcessing,
    autoGainControl: voiceProcessing,
    // 音乐/虚拟输入要的是未处理的立体声，与屏幕声保持一致口径
    ...(voiceProcessing
      ? {}
      : { voiceIsolation: false, channelCount: { ideal: 2 } }),
  }
}

/** getDisplayMedia 选项：systemAudio=false 时完全不请求音频，避免选择器误导 */
export function displayMediaOptions(
  video: MediaTrackConstraints,
  systemAudio = true
): DisplayMediaStreamOptions {
  if (!systemAudio) return { video, audio: false }
  return {
    video,
    audio: audioInputConstraints(false),
    systemAudio: 'include',
    windowAudio: 'window',
  } as DisplayMediaAudioHints
}
