import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * 秒数转 mm:ss / h:mm:ss
 * @param placeholder 无效输入时返回的占位文案
 */
export function formatDuration(seconds: number, placeholder = '00:00'): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return placeholder
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  const mm = m.toString().padStart(2, '0')
  const ss = s.toString().padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

/** 毫秒转 mm:ss / h:mm:ss；无效输入返回占位文案（默认 --:--） */
export function formatDurationMs(ms: number, placeholder = '--:--'): string {
  if (!Number.isFinite(ms) || ms <= 0) return placeholder
  return formatDuration(Math.floor(ms / 1000), placeholder)
}

/** 字节数转可读文件大小 */
export function formatFileSize(size?: number | null): string {
  if (size === undefined || size === null) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** ISO 时间转本地 HH:mm:ss */
export function formatIsoTime(iso: string): string {
  const date = new Date(iso)
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}
