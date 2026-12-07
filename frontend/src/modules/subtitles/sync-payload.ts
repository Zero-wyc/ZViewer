/**
 * 字幕同步载荷的构造与合并发送，纯函数加一个防抖定时器
 *
 * settings 包只有标量，几百字节，允许高频，用 createSettingsDebouncer 合并；
 * tracks 包带 cues 与源文本（24 分钟番剧约 200KB），只在加轨、删轨、提取完成时发；
 * 前端流式提取期间另按 createProgressBroadcaster 节流发进度快照。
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

/** 流式提取首个进度快照的延迟，等首批 cues 提交到状态后再发 */
export const PROGRESS_BROADCAST_FIRST_MS = 500
/** 进度快照的最小、最大间隔，毫秒 */
export const PROGRESS_BROADCAST_MIN_MS = 15_000
export const PROGRESS_BROADCAST_MAX_MS = 60_000
/** 每条 cue 给间隔增加的毫秒数：轨道越大单包越重，发得越稀 */
const PROGRESS_BROADCAST_MS_PER_CUE = 50

/**
 * 进度快照间隔，随已提取 cue 数线性增长，夹在 15s~60s
 *
 * 每个快照都是全量轨道，固定间隔会让总流量随提取时长二次增长
 */
export function progressBroadcastInterval(cueCount: number): number {
  const scaled = Math.max(0, cueCount) * PROGRESS_BROADCAST_MS_PER_CUE
  return Math.min(
    PROGRESS_BROADCAST_MAX_MS,
    Math.max(PROGRESS_BROADCAST_MIN_MS, scaled)
  )
}

export interface ProgressBroadcaster {
  /** 有新 cues 进轨时调用：首次短延迟后发，之后按间隔尾部触发 */
  notify: (cueCount: number) => void
  /** 提取结束或取消时调用，丢弃待发快照；定稿由调用方另行全量广播 */
  cancel: () => void
}

/**
 * 前端流式提取期间的进度快照调度器
 *
 * GB 级 MKV 经网盘 302 跳转时，稀疏提取完整扫完一条轨可能要 1~2 小时；
 * 只在提取结束时广播，房主秒级出字幕而观众长时间看不到。这里保证首批 cues
 * 到达后尽快同步一次，之后按间隔补发，窗口内有新 cues 就在窗口末尾补一包
 */
export function createProgressBroadcaster(
  send: () => void,
  opts: {
    firstDelayMs?: number
    intervalFor?: (cueCount: number) => number
  } = {}
): ProgressBroadcaster {
  const firstDelayMs = opts.firstDelayMs ?? PROGRESS_BROADCAST_FIRST_MS
  const intervalFor = opts.intervalFor ?? progressBroadcastInterval
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastSentAt: number | null = null
  let cancelled = false

  const fire = () => {
    timer = null
    if (cancelled) return
    lastSentAt = Date.now()
    send()
  }

  return {
    notify: (cueCount: number) => {
      if (cancelled || timer != null) return
      const delay =
        lastSentAt == null
          ? firstDelayMs
          : Math.max(0, lastSentAt + intervalFor(cueCount) - Date.now())
      timer = setTimeout(fire, delay)
    },
    cancel: () => {
      cancelled = true
      if (timer != null) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}
