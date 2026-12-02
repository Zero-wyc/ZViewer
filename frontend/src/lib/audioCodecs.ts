/** 浏览器 <video>/MSE 原生支持的音频编码白名单；白名单外的编码由引擎转码 */
export const BROWSER_SUPPORTED_AUDIO_CODECS = [
  'aac',
  'mp3',
  'opus',
  'vorbis',
  'flac',
] as const

/** 把 MP4RA codecs 名（mp4a.40.* → aac，mp4a.67/69/6b → mp3）归一到白名单短名 */
export function normalizeAudioCodec(
  audioCodec: string | null | undefined
): string | null {
  if (!audioCodec) return null
  const lower = audioCodec.toLowerCase()
  if (lower.startsWith('mp4a.40.')) return 'aac'
  if (lower === 'mp4a.67' || lower === 'mp4a.69' || lower === 'mp4a.6b') {
    return 'mp3'
  }
  return lower
}

/** 编码不在白名单时需转码；编码未知返回 false，由调用方按容器决定 */
export function needsBrowserTranscode(
  audioCodec: string | null | undefined
): boolean {
  const normalized = normalizeAudioCodec(audioCodec)
  if (!normalized) return false
  return !(BROWSER_SUPPORTED_AUDIO_CODECS as readonly string[]).includes(
    normalized
  )
}
