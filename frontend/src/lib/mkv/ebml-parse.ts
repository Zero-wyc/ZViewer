/**
 * EBML 字节层解析：VINT 读取、元素头解析与 Segment 数据区定位
 * 只处理内存缓冲内的字节，不持有解复用器状态，供内嵌字幕提取与稀疏 Range 读取复用
 */
import { t as translate } from '@/i18n'

/** 有效文件大小：非正数或非有限值视为未知 */
export function positiveFileSize(size?: number): number | null {
  return size != null && Number.isFinite(size) && size > 0 ? size : null
}

/** 从文件首块字节解析 Segment 数据区起始偏移（未知长度同样适用） */
export function parseSegmentDataStart(head: Uint8Array): number {
  // EBML Header: ID(1-4B) + Size VINT
  const e = parseElementHeader(head, 0)
  if (!e) throw new Error(translate('EBML 头解析失败'))
  let pos = e.end
  for (let guard = 0; guard < 16; guard++) {
    const el = parseElementHeader(head, pos)
    if (!el) break
    if (el.id === 0x18538067) {
      return el.dataStart
    }
    if (el.end < 0) break
    pos = el.end
  }
  throw new Error(translate('未找到 Segment 元素'))
}

export interface ParsedElement {
  id: number
  size: number
  dataStart: number
  end: number // unknown size 时 -1
}

/** 在缓冲内解析元素头（ID + Size VINT）；数据不足返回 null */
export function parseElementHeader(
  buf: Uint8Array,
  off: number
): ParsedElement | null {
  const idv = readVintBytes(buf, off, true)
  if (!idv) return null
  const szv = readVintBytes(buf, off + idv.length, false)
  if (!szv) return null
  const dataStart = off + idv.length + szv.length
  return {
    id: idv.value,
    size: szv.value,
    dataStart,
    end: szv.value >= 2 ** 56 ? -1 : dataStart + szv.value,
  }
}

/** VINT 解析：keepMarker=true 时按 ID 语义保留标记位 */
export function readVintBytes(
  buf: Uint8Array,
  off: number,
  keepMarker: boolean
): { value: number; length: number } | null {
  if (off >= buf.length) return null
  const first = buf[off]!
  if (first === 0) return null
  let len = 1
  let mask = 0x80
  while (!(first & mask)) {
    len++
    mask >>= 1
    if (len > 8) return null
  }
  if (off + len > buf.length) return null
  let value = keepMarker ? first : first & (mask - 1)
  for (let i = 1; i < len; i++) value = value * 256 + buf[off + i]!
  return { value, length: len }
}
