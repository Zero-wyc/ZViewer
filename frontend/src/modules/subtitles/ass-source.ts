/**
 * ASS/SSA 脚本文本拼装（纯函数，无平台依赖，可单测）。
 *
 * libass 需要「一份完整脚本」，而 MKV 内嵌 ASS 轨是「codecPrivate 头 + 逐帧
 * Dialogue 行」的形态：这里负责把两者拼成合法脚本，并对外暴露可增量累积的
 * 形式（prologue 一次 + 每帧一行），供流式提取边提取边喂渲染器。
 *
 * 背景见 mkv-embedded.ts 的 assembleAss / streamMkvSubtitleTrack。
 */

/**
 * 新开一段 [Events] 的头部。
 *
 * 为什么不是直接复用 codecPrivate 里的 [Events]：codecPrivate 可能自带
 * [Events]（含 Comment 事件）且其后跟随 [Fonts]/[Graphics] 等段，
 * Dialogue 必须落在一个新开的 [Events] 段里，否则会被塞进 [Fonts] 段整体忽略。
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
 * 组装脚本前部：轨道头 + 新开的 [Events] 段头。
 *
 * 拼出 `prologue + 若干个 assDialogueLine()` 即为完整、可被 libass 直接渲染
 * 的脚本；也能被本项目的 parseSubtitle 解析（多 [Events] 段是合法 ASS）。
 */
export function assScriptPrologue(header: string): string {
  return normalizeAssHeader(header) + ASS_EVENTS_HEADER
}

/**
 * 去掉 Matroska 字幕帧的前两个字段（ReadOrder、Layer）。
 *
 * 帧是 9 字段 `ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text`，
 * Dialogue 是 10 字段（多出 Start/End），所以只去掉前两个字段、其余原样保留。
 * 少去一个会让后续整体错位一格：Text 变成 "Effect,Text"，Effect 为空时
 * 字幕文本首字符会多出一个逗号。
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
