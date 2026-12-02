/**
 * 从 B站 视频标题提取歌曲名（启发式）：剥离【】[]（）、保留《》内歌名、清掉画质/版本噪声词、按 -｜/ 取主段
 * 结果仅作初始关键词，输入框可手动修正
 */
export function extractSongTitle(rawTitle: string): string {
  let t = rawTitle
  t = t.replace(/【[^】]*】/g, ' ')
  t = t.replace(/\[[^\]]*\]/g, ' ')
  t = t.replace(/《([^》]*)》/g, ' $1 ')
  t = t.replace(/（[^）]*）/g, ' ')
  t = t.replace(/\([^)]*\)/g, ' ')
  // 英文/数字噪声词用 \b 定界避免误伤
  // 中文不能套 \b：中文字符非 \w，词边界不成立，空格包围时会静默失效
  t = t.replace(
    /\b(4K|8K|1080P|720P|480P|60FPS|120FPS|Hi-?Res|MV|PV|Live)\b/gi,
    ' '
  )
  t = t.replace(/无损|高清|蓝光|官方|纯享|完整版|正片/g, ' ')
  t = (t.split(/[|｜/／]/)[0] ?? t).split(/\s*[-–—]\s*/)[0] ?? t
  return t.replace(/\s+/g, ' ').trim()
}
