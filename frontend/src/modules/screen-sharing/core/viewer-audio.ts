/**
 * 观众端播放音量：用户没动过音量时完全不接 Web Audio，走原生播放。
 * 首次偏离 100% 才建图，增益模式 0–200%，元素 muted 恒为 true 避免双份播放。
 * AudioContext 起不来就退回 100% 原生控制。
 * 接管期间不能用 video.muted 判断用户是否静音
 */

export interface ViewerAudioSnapshot {
  /** 0–maxLevel，1 表示原始音量。 */
  level: number
  muted: boolean
  /** 是否支持超过 100%（AudioContext 可用）。 */
  boostAvailable: boolean
}

export class ViewerAudio {
  private level = 1
  private muted = false
  private boostAvailable = typeof AudioContext !== 'undefined'
  private context: AudioContext | null = null
  private gain: GainNode | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private track: MediaStreamTrack | null = null
  private disposed = false

  private readonly video: HTMLVideoElement
  private readonly onChange: (snapshot: ViewerAudioSnapshot) => void
  /** 增益上限；2 = 200%。 */
  private readonly maxLevel: number
  /** 建上下文的入口；测试注入假 AudioContext，生产走默认的 new。 */
  private readonly createContext: (() => AudioContext) | null

  constructor(
    video: HTMLVideoElement,
    onChange: (snapshot: ViewerAudioSnapshot) => void,
    maxLevel = 2,
    createContext?: () => AudioContext
  ) {
    this.video = video
    this.onChange = onChange
    this.maxLevel = maxLevel
    this.createContext = createContext ?? null
    this.boostAvailable =
      typeof AudioContext !== 'undefined' || this.createContext !== null
    this.level = video.volume
    this.muted = video.muted
    video.addEventListener('play', this.onPlay)
    video.addEventListener('volumechange', this.onNativeVolume)
    for (const event of ['pause', 'ended']) {
      video.addEventListener(event, this.sync)
    }
    onChange(this.snapshot)
  }

  get snapshot(): ViewerAudioSnapshot {
    return {
      level: this.level,
      muted: this.muted,
      boostAvailable: this.boostAvailable,
    }
  }

  /** 绑定远端流；换流只换源节点，不动 GainNode 与状态。 */
  bind(stream: MediaStream | null): void {
    if (this.disposed) return
    const track = stream?.getAudioTracks()[0] ?? null
    if (track !== this.track) {
      this.track = track
      this.bindSource()
    }
    this.sync()
  }

  setLevel(level: number): void {
    if (this.disposed || !Number.isFinite(level)) return
    this.level = Math.max(
      0,
      Math.min(this.boostAvailable ? this.maxLevel : 1, level)
    )
    // 真正偏离 100% 时才建图，默认路径保持原生播放
    if (this.level !== 1 && this.boostAvailable && !this.context) {
      try {
        this.context = this.createContext
          ? this.createContext()
          : new AudioContext()
        this.gain = this.context.createGain()
        this.gain.gain.value = 0
        this.gain.connect(this.context.destination)
        this.context.addEventListener('statechange', this.sync)
        this.bindSource()
      } catch {
        this.disableBoost()
      }
    }
    this.resume()
    this.sync()
    this.onChange(this.snapshot)
  }

  setMuted(muted: boolean): void {
    if (this.disposed) return
    this.muted = muted
    // 取消静音是用户手势，借此恢复被挂起的上下文
    if (!muted) this.resume()
    this.sync()
    this.onChange(this.snapshot)
  }

  resume(): void {
    const context = this.context
    if (this.disposed || !context || context.state === 'running') return
    void context.resume().then(
      () => {
        if (this.context === context) this.sync()
      },
      () => {
        if (this.context === context) this.disableBoost()
      }
    )
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.video.removeEventListener('play', this.onPlay)
    this.video.removeEventListener('volumechange', this.onNativeVolume)
    for (const event of ['pause', 'ended']) {
      this.video.removeEventListener(event, this.sync)
    }
    this.releaseGraph()
    this.video.volume = Math.min(this.level, 1)
    this.video.muted = this.muted
  }

  private bindSource(): void {
    this.source?.disconnect()
    this.source = null
    if (!this.context || !this.gain || !this.track) return
    try {
      // 换流必须重建源节点，只换 MediaStream 里的 track 不生效
      this.source = this.context.createMediaStreamSource(
        new MediaStream([this.track])
      )
      this.source.connect(this.gain)
    } catch {
      this.disableBoost()
    }
  }

  /** 把「用户意图」翻译成元素属性与增益值。任何状态变化最后都落到这里。 */
  private readonly sync = (): void => {
    if (this.disposed) return
    const boosted = this.context?.state === 'running' && this.source !== null
    if (this.gain) {
      this.gain.gain.value =
        boosted && !this.muted && !this.video.paused && !this.video.ended
          ? this.level
          : 0
    }
    this.video.volume = Math.min(this.level, 1)
    // 增益模式下元素必须静音，否则同一路声音播两次
    this.video.muted = this.muted || this.level === 0 || boosted
  }

  private readonly onPlay = (): void => {
    this.resume()
    this.sync()
  }

  /** 外部改原生音量/静音时：增益模式下忽略，避免覆盖用户意图 */
  private readonly onNativeVolume = (): void => {
    if (this.disposed || this.context) return
    const { volume, muted } = this.video
    // sync() 排队的 volumechange 不算用户操作
    if (this.level === volume && (this.muted || this.level === 0) === muted) {
      return
    }
    this.level = volume
    this.muted = muted
    this.onChange(this.snapshot)
  }

  private disableBoost(): void {
    this.boostAvailable = false
    this.releaseGraph()
    this.level = Math.min(this.level, 1)
    this.sync()
    this.onChange(this.snapshot)
  }

  private releaseGraph(): void {
    this.source?.disconnect()
    this.source = null
    this.gain?.disconnect()
    this.gain = null
    const context = this.context
    this.context = null
    if (context) {
      context.removeEventListener('statechange', this.sync)
      void context.close().catch(() => undefined)
    }
  }
}
