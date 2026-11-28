/**
 * 字幕同步载荷的构造与合并发送（纯函数 + 一个定时器封装，无 React/socket 依赖）。
 *
 * 背景：原来房主每次改设置都发一整包 `subtitle-update`，里面同时带
 * `cues` 与 ASS 源文本——一份 24 分钟番剧实测约 200KB。而字号/描边/位移是
 * 滑杆连续触发的，拖一次（20 档）等于给每个观众发 4MB。
 *
 * 拆成两包后：
 *  - settings：只有标量，几百字节，允许高频 → 用 `createSettingsDebouncer` 合并
 *  - tracks：cues + 源文本，只在加轨/删轨/提取完成时发一次（不走这里）
 *
 * 两个包的字段全部可选，接收端「缺哪个键就沿用本地」，所以旧版整份
 * `subtitle-update` 与新拆分的两包能用同一套合并逻辑处理。
 */

/** 设置包的防抖窗口（毫秒）。180ms 用户感知不到，但足以把一拖 20 档压成 1~2 包 */
export const SUBTITLE_SETTINGS_DEBOUNCE_MS = 180

/** 字幕设置里需要同步给其它端的标量字段（**不含**轨道内容） */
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
 * 构造设置包。
 *
 * 显式逐字段挑选而不是 `{...state}` 展开：展开会把 `subtitleTracks` 一起带进
 * 来，等于拆分白做（一包又是 200KB）。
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
 * 尾部触发的防抖器。
 *
 * 只保留最后一次状态：滑杆从 6% 拖到 12% 的过程里中间值对观众没有意义，
 * 最终值才是。`flush()` 用于轨道变化——那种场景不能等 180ms。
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
