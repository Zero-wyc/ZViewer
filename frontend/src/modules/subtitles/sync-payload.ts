/**
 * 字幕同步载荷的构造与合并发送，纯函数加一个防抖定时器
 *
 * settings 包只有标量，几百字节，允许高频，用 createSettingsDebouncer 合并；
 * tracks 包带 cues 与源文本（24 分钟番剧约 200KB），只在加轨、删轨、提取完成时发。
 * 两包字段全部可选，接收端缺哪个键就沿用本地，旧版整份 subtitle-update 走同一套合并逻辑。
 */

/** 设置包防抖窗口，毫秒；足以把一拖 20 档压成 1~2 包 */
export const SUBTITLE_SETTINGS_DEBOUNCE_MS = 180

/** 需要同步给其他端的标量字段，不含轨道内容 */
export interface SubtitleSettingsPayload {
  enabled: boolean
  activeIndex: number
  fontScale: number
  offset: number
  shiftX: number
  shiftY: number
  strokeWidth: number
  shadowBlur: number
  fontFamily: string
}

/**
 * 构造设置包
 *
 * 逐字段挑选而非展开：展开会把 subtitleTracks 一起带上，等于没拆分
 */
export function buildSettingsPayload(
  fields: SubtitleSettingsPayload
): SubtitleSettingsPayload {
  return {
    enabled: fields.enabled,
    activeIndex: fields.activeIndex,
    fontScale: fields.fontScale,
    offset: fields.offset,
    shiftX: fields.shiftX,
    shiftY: fields.shiftY,
    strokeWidth: fields.strokeWidth,
    shadowBlur: fields.shadowBlur,
    fontFamily: fields.fontFamily,
  }
}

interface DebouncedSender<T> {
  /** 记录最新一份，到点后只发它（尾部触发） */
  push: (payload: T) => void
  /** 立即发出待发包（轨道变化时用，保证设置与轨道同批到达） */
  flush: () => void
  /** 丢弃待发包（离开房间/卸载时用） */
  cancel: () => void
  /** 是否有待发包 */
  pending: () => boolean
}

/**
 * 尾部触发的防抖器，只保留最后一次状态
 *
 * 滑杆中间值对观众没有意义，最终值才是；轨道变化时用 flush 立即发，不能等 180ms
 */
export function createSettingsDebouncer<T>(
  send: (payload: T) => void,
  delayMs: number = SUBTITLE_SETTINGS_DEBOUNCE_MS
): DebouncedSender<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  let latest: T | null = null

  const clear = () => {
    if (timer != null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const fire = () => {
    clear()
    const payload = latest
    latest = null
    if (payload != null) send(payload)
  }

  return {
    push: (payload: T) => {
      latest = payload
      if (timer != null) return
      timer = setTimeout(() => {
        timer = null
        const pending = latest
        latest = null
        if (pending != null) send(pending)
      }, delayMs)
    },
    flush: fire,
    cancel: () => {
      clear()
      latest = null
    },
    pending: () => latest != null,
  }
}
