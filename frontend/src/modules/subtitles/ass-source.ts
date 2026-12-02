/**
 * ASS/SSA 脚本文本拼装，纯函数无平台依赖
 *
 * libass 要一份完整脚本，而 MKV 内嵌 ASS 轨是 codecPrivate 头加逐帧 Dialogue 行，
 * 这里把两者拼成合法脚本，并提供 prologue 一次 + 每帧一行的增量形式。
 */

/**
 * 新开一段 [Events] 的头部
 *
 * codecPrivate 可能自带 [Events]（含 Comment 事件）且后跟 [Fonts]/[Graphics] 段，
 * Dialogue 必须落在新开的 [Events] 段里，否则会被并入 [Fonts] 段整体忽略
 */
export const ASS_EVENTS_HEADER =
  '\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'

/** 毫秒 → ASS 时间码 H:MM:SS.CS（百分秒） */
export function msToAssTime(ms: number): string {
  const cs = Math.floor(ms / 10) % 100
  const s = Math.floor(ms / 1000) % 60
  const m = Math.floor(ms / 60000) % 60
  const h = Math.floor(ms / 3600000)
  return `${h}:${pad2(m)}:${pad2(s)}.${pad2(cs)}`
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** 轨道头（[Script Info] + [V4+ Styles] 等）标准化：统一 LF、去掉尾部空白 */
export function normalizeAssHeader(header: string): string {
  return header.replace(/\r\n/g, '\n').replace(/\s+$/, '')
}

/**
 * 组装脚本前部：轨道头 + 新开的 [Events] 段头
 *
 * 拼上若干 assDialogueLine 即为完整脚本，parseSubtitle 也能解析（多 [Events] 段合法）
 */
export function assScriptPrologue(header: string): string {
  return normalizeAssHeader(header) + ASS_EVENTS_HEADER
}

/**
 * 去掉 Matroska 字幕帧的前两个字段（ReadOrder、Layer）
 *
 * 帧是 9 字段，Dialogue 是 10 字段（多出 Start/End），只去前两个字段。
 * 少去一个会整体错位一格，Effect 为空时文本首字符会多一个逗号
 */
export function stripAssFramePrefix(raw: string): string {
  const c1 = raw.indexOf(',')
  const c2 = c1 >= 0 ? raw.indexOf(',', c1 + 1) : -1
  return c2 >= 0 ? raw.slice(c2 + 1) : raw
}

/** 单帧 → 一行 Dialogue */
export function assDialogueLine(
  raw: string,
  startMs: number,
  endMs: number
): string {
  return `Dialogue: 0,${msToAssTime(startMs)},${msToAssTime(endMs)},${stripAssFramePrefix(raw)}`
}
