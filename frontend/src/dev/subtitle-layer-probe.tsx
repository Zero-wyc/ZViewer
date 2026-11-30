/**
 * SubtitleLayer 挂载探针（dev server 手动打开）。
 *
 * 目的：在没有后端/房间的环境下跑**真实组件**，覆盖 P2 分派与 P4 回归矩阵：
 *
 *  P2 分派：libass ↔ 兼容层切换、sourceComplete=false 回退、失败降级。
 *  P4 尺寸：容器比例切换（16:9 / 4:3 / 9:16 / 360×640 竖屏）与全屏后，
 *           canvas 必须贴合「画面矩形」（contain 扣黑边），不是贴合容器。
 *  P4 层级：模拟 ArtPlayer 的 `.art-layers`(z40) 与自定义控制栏(z70)，
 *           确认字幕不会盖住弹幕与控制栏。
 *  P4 格式：SRT（无 source）与 PGS（bitmap）必须恒走兼容层。
 *  P4 性能：高密度 ASS（20 条同屏 + blur/move）播放时的帧间隔与长任务。
 *
 * 打开：`npm run dev -w frontend` → http://localhost:5174/subtitle-layer-probe.html
 * 自动化：`node scripts/probe-libass.mjs`（仓库根，需先起 dev server 或传 URL）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SubtitleLayer } from '@/components/VideoPlayer/SubtitleLayer'
import { FontPickerPanel } from '@/components/ui/FontPicker'
import { parseSubtitle, type ParsedCue } from '@/lib/subtitleParser'
import type { SubtitleRendererPreference } from '@/lib/subtitle-renderer-support'
import type { SubtitleTrack } from '@/hooks/useSubtitles'

const VIDEO_W = 1280
const VIDEO_H = 720

// 两条样式刻意用不同 Fontname：
//   Default →「微软雅黑」（国内 ASS 最常见，我们不带这个字体）验证 libass 回退到自己注册的字体；
//   Sign    →「Noto Sans SC」验证精确命中。
const ASS = `[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
ScaledBorderAndShadow: yes
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,微软雅黑,44,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,40,1
Style: Sign,Noto Sans SC,56,&H0000D7FF,&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,4,2,8,40,40,30,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.30,0:00:03.00,Default,,0,0,0,,{\\pos(640,640)}libass 渲染：底部定位台词
Dialogue: 0,0:00:00.30,0:00:03.00,Sign,,0,0,0,,{\\pos(640,90)\\fad(200,200)}顶部 Sign 样式
Dialogue: 0,0:00:03.00,0:00:06.00,Default,,0,0,0,,{\\move(160,360,1120,360,3000,6000)}移动字幕 \\move
Dialogue: 0,0:00:06.00,0:00:08.00,Default,,0,0,0,,{\\fad(300,300)\\t(0,1500,\\fscx130\\fscy130)}淡入放大 \\t 与{\\b1}加粗{\\b0}混排
Dialogue: 0,0:00:00.30,0:00:03.00,Default,,0,0,0,,{\\pos(640,470)\\fnNoto Sans SC}繁體字幕也要出字：觀眾與動畫
`

const SRT = `1
00:00:00,300 --> 00:00:03,000
兼容层（SRT）：没有 ASS 源文本

2
00:00:03,000 --> 00:00:06,000
这条不应该被 libass 接管
`

/** PGS 位图 cue：内容在 bitmap 里，文本为空 */
const PGS_CUES: ParsedCue[] = [
  {
    start: 0.3,
    end: 6,
    text: '',
    bitmap: {
      // 1×1 白色 PNG：兼容层只渲染 data:image/png 前缀的位图
      src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      x: 400,
      y: 600,
      width: 480,
      height: 90,
      canvasWidth: VIDEO_W,
      canvasHeight: VIDEO_H,
    },
  },
]

/**
 * 高密度 ASS：每 0.1s 一条、持续 2s ⇒ 稳态 20 条同屏，
 * 每条都带 \pos + \move + \blur + \bord + \t，接近排版复杂 OP 的负载。
 */
function buildDenseAss(): string {
  const head = `[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,微软雅黑,40,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,2,2,40,40,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
  const lines: string[] = []
  const ts = (t: number) => {
    const cs = Math.floor((t % 1) * 100)
    const s = Math.floor(t) % 60
    const m = Math.floor(t / 60) % 60
    const h = Math.floor(t / 3600)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${h}:${p(m)}:${p(s)}.${p(cs)}`
  }
  for (let i = 0; i < 80; i++) {
    const start = 0.2 + i * 0.1
    const x = 120 + ((i * 97) % 1040)
    const y = 140 + ((i * 53) % 420)
    lines.push(
      `Dialogue: 0,${ts(start)},${ts(start + 2)},Default,,0,0,0,,` +
        `{\\pos(${x},${y})\\blur1\\bord2\\t(0,800,\\fscx115\\fscy115)}高密度排版测试 ${i} 号`
    )
  }
  return head + lines.join('\n') + '\n'
}

const DENSE_ASS = buildDenseAss()

type TrackKind = 'ass' | 'srt' | 'pgs'
type AspectName = '16:9' | '4:3' | '9:16' | '360x640'

/**
 * 每个比例给明确像素尺寸，而不是只写 aspect-ratio：
 * 容器高度一旦被 max-height 夹住，aspect-ratio 就失效，切换比例等于没切
 * （第一版探针就是这样「全绿」但什么都没测到）。
 */
const STAGE_SIZE: Record<AspectName, { width: number; height: number }> = {
  '16:9': { width: 854, height: 480 },
  '4:3': { width: 720, height: 540 },
  '9:16': { width: 320, height: 569 },
  '360x640': { width: 360, height: 640 },
}

interface ProbeState {
  mode: SubtitleRendererPreference
  kind: TrackKind
  dense: boolean
  hasCanvas: boolean
  canvasRect: { x: number; y: number; w: number; h: number } | null
  /** 期望的「画面矩形」（contain 比例，已扣黑边），与 canvas 对比 */
  expectedRect: { x: number; y: number; w: number; h: number } | null
  /** canvas 与画面矩形的最大偏差 px */
  maxDelta: number | null
  hasCompatDom: boolean
  compatText: string
  canvasZIndex: number | null
  /** 挂载时是否已主动画过一帧（暂停进房的关键路径） */
  canvasPrimed: boolean
  /** video 自身的层级：ArtPlayer 是 10，画布必须比它高 */
  videoZIndex: number | null
  layerZIndex: number | null
  stage: { w: number; h: number }
  currentTime: number
  videoPaused: boolean
  fullscreen: boolean
}

interface PerfResult {
  frames: number
  fps: number
  p50: number
  p95: number
  max: number
  jank: number
  longTaskTotal: number
  longTaskMax: number
  longTasks: number
  /** 采样窗口内视频解码帧数 / 丢帧数（getVideoPlaybackQuality） */
  videoFrames: number
  droppedFrames: number
}

export function App() {
  const [video, setVideo] = useState<HTMLVideoElement | null>(null)
  const [fontFamily, setFontFamily] = useState('')
  const [mode, setMode] = useState<SubtitleRendererPreference>('libass')
  /** 用于验证「未定型 → 兼容层」这条分派规则 */
  const [complete, setComplete] = useState(true)
  const [kind, setKind] = useState<TrackKind>('ass')
  const [dense, setDense] = useState(false)
  const [aspect, setAspect] = useState<AspectName>('16:9')
  const [status, setStatus] = useState<ProbeState | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  // 通过 ref 拿 video：React Compiler 不允许直接改 state 里的 DOM 节点
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const generatingRef = useRef(false)

  const track: SubtitleTrack = useMemo(() => {
    if (kind === 'srt') {
      return { cues: parseSubtitle(SRT, 'srt'), label: 'probe.srt' }
    }
    if (kind === 'pgs') {
      return { cues: PGS_CUES, label: 'probe.pgs', bitmap: true }
    }
    const text = dense ? DENSE_ASS : ASS
    return {
      cues: parseSubtitle(text, 'ass'),
      label: dense ? 'dense.ass' : 'probe.ass',
      source: { text, format: 'ass' as const },
      sourceComplete: complete,
    }
  }, [kind, dense, complete])

  // 合成测试视频：1280×720、8s、红框 + 时间码
  useEffect(() => {
    const el = videoRef.current
    if (!el || generatingRef.current) return
    generatingRef.current = true
    void (async () => {
      const canvas = document.createElement('canvas')
      canvas.width = VIDEO_W
      canvas.height = VIDEO_H
      const ctx = canvas.getContext('2d')!
      const stream = canvas.captureStream(30)
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
        ? 'video/webm;codecs=vp9'
        : 'video/webm'
      const recorder = new MediaRecorder(stream, { mimeType: mime })
      const chunks: BlobPart[] = []
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data)
      }
      const done = new Promise<void>((r) => {
        recorder.onstop = () => r()
      })
      recorder.start()
      const start = performance.now()
      await new Promise<void>((resolve) => {
        const draw = () => {
          const t = (performance.now() - start) / 1000
          ctx.fillStyle = '#101820'
          ctx.fillRect(0, 0, VIDEO_W, VIDEO_H)
          ctx.strokeStyle = '#f85149'
          ctx.lineWidth = 6
          ctx.strokeRect(3, 3, VIDEO_W - 6, VIDEO_H - 6)
          ctx.fillStyle = '#ffffff'
          ctx.font = '600 72px "Segoe UI", system-ui, sans-serif'
          ctx.textAlign = 'center'
          ctx.fillText(`${t.toFixed(2)}s`, VIDEO_W / 2, 340)
          if (t < 8) requestAnimationFrame(draw)
          else resolve()
        }
        draw()
      })
      recorder.stop()
      await done
      stream.getTracks().forEach((t) => t.stop())
      el.src = URL.createObjectURL(new Blob(chunks, { type: mime }))
      el.loop = true
      await new Promise<void>((resolve) => {
        if (el.readyState >= 2) resolve()
        else el.addEventListener('loadeddata', () => resolve(), { once: true })
      })
      await el.play().catch(() => undefined)
    })()
  }, [video])

  const readState = useCallback((): ProbeState => {
    const stage = stageRef.current
    const stageRect = stage?.getBoundingClientRect()
    const canvas = stage?.querySelector<HTMLCanvasElement>('canvas.JASSUB')
    const canvasBox = canvas?.getBoundingClientRect()
    const compat = stage?.querySelector<HTMLDivElement>(
      '[data-subtitle-compat]'
    )
    const layer = stage?.querySelector<HTMLElement>('[data-probe-layers]')
    const sw = stageRect?.width ?? 0
    const sh = stageRect?.height ?? 0
    // contain：与 JASSUB 的 _getElementBoundingBox 同口径，用来独立校核
    const scale = sw > 0 && sh > 0 ? Math.min(sw / VIDEO_W, sh / VIDEO_H) : 0
    const expected =
      scale > 0
        ? {
            x: (sw - VIDEO_W * scale) / 2,
            y: (sh - VIDEO_H * scale) / 2,
            w: VIDEO_W * scale,
            h: VIDEO_H * scale,
          }
        : null
    const canvasRect =
      canvasBox && stageRect
        ? {
            x: Math.round(canvasBox.left - stageRect.left),
            y: Math.round(canvasBox.top - stageRect.top),
            w: Math.round(canvasBox.width),
            h: Math.round(canvasBox.height),
          }
        : null
    let maxDelta: number | null = null
    if (expected && canvasRect) {
      maxDelta = Math.round(
        Math.max(
          Math.abs(expected.x - canvasRect.x),
          Math.abs(expected.y - canvasRect.y),
          Math.abs(expected.w - canvasRect.w),
          Math.abs(expected.h - canvasRect.h)
        )
      )
    }
    return {
      mode,
      kind,
      dense,
      hasCanvas: Boolean(canvas),
      canvasRect,
      expectedRect: expected
        ? {
            x: Math.round(expected.x),
            y: Math.round(expected.y),
            w: Math.round(expected.w),
            h: Math.round(expected.h),
          }
        : null,
      maxDelta,
      hasCompatDom: Boolean(compat && compat.childElementCount > 0),
      compatText: compat?.textContent?.slice(0, 40) ?? '',
      canvasZIndex: canvas
        ? Number(getComputedStyle(canvas).zIndex) || null
        : null,
      canvasPrimed: canvas?.getAttribute('data-zviewer-primed') === '1',
      videoZIndex: video
        ? Number(getComputedStyle(video).zIndex) || null
        : null,
      layerZIndex: layer
        ? Number(getComputedStyle(layer).zIndex) || null
        : null,
      stage: { w: Math.round(sw), h: Math.round(sh) },
      currentTime: video?.currentTime ?? 0,
      videoPaused: video?.paused ?? true,
      fullscreen: Boolean(
        document.fullscreenElement &&
        stage &&
        document.fullscreenElement === stage
      ),
    }
  }, [mode, kind, dense, video])

  useEffect(() => {
    const timer = window.setInterval(() => setStatus(readState()), 400)
    return () => window.clearInterval(timer)
  }, [readState])

  useEffect(() => {
    const api = {
      setMode,
      setComplete,
      setKind,
      setDense,
      setAspect,
      seek: (t: number) => {
        if (video) video.currentTime = t
      },
      state: readState,
      /** 进入/退出容器全屏（与产品一致：对 stage 容器全屏，不碰 video） */
      fullscreen: async (on: boolean) => {
        const stage = stageRef.current
        if (!stage) return false
        if (on && !document.fullscreenElement) {
          await stage.requestFullscreen().catch(() => undefined)
        } else if (!on && document.fullscreenElement) {
          await document.exitFullscreen().catch(() => undefined)
        }
        return Boolean(document.fullscreenElement)
      },
      ready: async () => {
        const el = video
        if (!el) throw new Error('no video')
        while (el.readyState < 2) await new Promise((r) => setTimeout(r, 50))
        await el.play().catch(() => undefined)
        el.pause()
        el.currentTime = 1
        await new Promise((r) => setTimeout(r, 1200))
      },
      /** 帧间隔与长任务采样：字幕压力测试用 */
      perf: async (seconds = 3): Promise<PerfResult> => {
        const el = video
        if (!el) throw new Error('no video')
        el.currentTime = 0.2
        const q0 = el.getVideoPlaybackQuality?.()
        await el.play().catch(() => undefined)
        const intervals: number[] = []
        const long: number[] = []
        let po: PerformanceObserver | null = null
        try {
          po = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) long.push(entry.duration)
          })
          po.observe({ entryTypes: ['longtask'] })
        } catch {
          // 部分环境不支持 longtask（如 Safari），退化为只看帧间隔
        }
        await new Promise<void>((resolve) => {
          const t0 = performance.now()
          let last = t0
          const tick = () => {
            const now = performance.now()
            intervals.push(now - last)
            last = now
            if (now - t0 < seconds * 1000) requestAnimationFrame(tick)
            else resolve()
          }
          requestAnimationFrame(tick)
        })
        po?.disconnect()
        el.pause()
        const q1 = el.getVideoPlaybackQuality?.()
        const sorted = [...intervals].sort((a, b) => a - b)
        const at = (q: number) =>
          Math.round(
            sorted[
              Math.min(sorted.length - 1, Math.floor(sorted.length * q))
            ] ?? 0
          )
        return {
          frames: intervals.length,
          fps: Math.round((intervals.length / seconds) * 10) / 10,
          p50: at(0.5),
          p95: at(0.95),
          max: Math.round(Math.max(...intervals)),
          jank: intervals.filter((d) => d > 25).length,
          longTaskTotal: Math.round(long.reduce((a, b) => a + b, 0)),
          longTaskMax: Math.round(Math.max(0, ...long)),
          longTasks: long.length,
          videoFrames:
            q1 && q0 ? q1.totalVideoFrames - q0.totalVideoFrames : -1,
          droppedFrames:
            q1 && q0 ? q1.droppedVideoFrames - q0.droppedVideoFrames : -1,
        }
      },
    }
    ;(window as unknown as { __layerProbe: typeof api }).__layerProbe = api
  }, [readState, video])

  return (
    <div>
      <div
        className="stage"
        ref={stageRef}
        style={{
          width: STAGE_SIZE[aspect].width,
          height: STAGE_SIZE[aspect].height,
          maxWidth: '100%',
        }}
      >
        {/* 刻意复刻 ArtPlayer：video 是 position:absolute + z-index:10。
            画布若写死 z-index:1 就会被视频盖住——真实房间踩过这个坑，
            探针不加这行就会「全绿但线上看不到字幕」。 */}
        <video
          ref={(el) => {
            videoRef.current = el
            setVideo(el)
          }}
          muted
          playsInline
          style={{ position: 'absolute', inset: 0, zIndex: 10 }}
        />
        <SubtitleLayer
          video={video}
          cues={track.cues}
          enabled
          fontScale={6}
          offset={0}
          fontFamily={fontFamily}
          track={track}
          trackKey={`probe:${kind}:${complete}:${dense}`}
          rendererPreference={mode}
        />
        {/* 模拟 ArtPlayer 的 .art-layers（z-index 40）：弹幕必须压在字幕之上 */}
        <div
          data-probe-layers
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 40,
            pointerEvents: 'none',
          }}
        >
          <div
            style={{
              position: 'absolute',
              top: '18%',
              left: 0,
              right: 0,
              textAlign: 'center',
              color: '#ff5c5c',
              fontSize: 26,
              fontWeight: 700,
              textShadow: '0 2px 4px #000',
            }}
          >
            弹幕层（z-index 40）：应压在字幕之上
          </div>
        </div>
        {/* 模拟自定义控制栏（z-index 70）：字幕与弹幕都不得遮挡 */}
        <div
          data-probe-controls
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: 44,
            zIndex: 70,
            display: 'flex',
            alignItems: 'center',
            padding: '0 12px',
            color: '#fff',
            fontSize: 13,
            background: 'linear-gradient(transparent, rgba(0,0,0,0.85))',
          }}
        >
          控制栏（z-index 70）▶ ─────●───── ⛶
        </div>
      </div>
      <div className="row">
        <button onClick={() => setMode('libass')}>libass</button>
        <button onClick={() => setMode('compat')}>兼容模式</button>
        <button onClick={() => setKind('ass')}>ASS</button>
        <button onClick={() => setKind('srt')}>SRT</button>
        <button onClick={() => setKind('pgs')}>PGS</button>
        <button onClick={() => setDense((v) => !v)}>
          {dense ? '高密度 ON' : '高密度 OFF'}
        </button>
        {(Object.keys(STAGE_SIZE) as AspectName[]).map((name) => (
          <button key={name} onClick={() => setAspect(name)}>
            {name}
          </button>
        ))}
        <label>
          <input
            type="checkbox"
            checked={complete}
            onChange={(e) => setComplete(e.target.checked)}
          />{' '}
          sourceComplete
        </label>
      </div>
      <details>
        <summary>Subtitle font</summary>
        <div style={{ maxHeight: 170, overflowY: 'auto' }}>
          <FontPickerPanel value={fontFamily} onChange={setFontFamily} />
        </div>
      </details>
      <pre>{status ? JSON.stringify(status, null, 1) : '—'}</pre>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
