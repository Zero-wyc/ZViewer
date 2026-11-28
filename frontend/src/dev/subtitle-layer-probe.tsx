/**
 * SubtitleLayer 挂载探针（P2 验证用，dev server 手动打开）。
 *
 * 目的：在没有后端/房间的环境下跑真实组件，验证
 *  1. libass 分支能挂上（canvas 出现、黑边定位、CJK 出字）
 *  2. 切到兼容模式后 canvas 被销毁、HTML 层接管
 *  3. 分派规则：无 source / sourceComplete=false 时恒走兼容层
 *
 * 打开：`npm run dev -w frontend` → http://localhost:5174/subtitle-layer-probe.html
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SubtitleLayer } from '@/components/VideoPlayer/SubtitleLayer'
import { parseSubtitle } from '@/lib/subtitleParser'
import type { SubtitleRendererPreference } from '@/lib/subtitle-renderer-support'
import type { SubtitleTrack } from '@/hooks/useSubtitles'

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
Dialogue: 0,0:00:00.30,0:00:03.00,Default,,0,0,0,,{\pos(640,470)}繁體字幕也要出字：觀眾與動畫
`

interface ProbeState {
  mode: SubtitleRendererPreference
  hasCanvas: boolean
  canvasRect: { x: number; y: number; w: number; h: number } | null
  hasCompatDom: boolean
  currentTime: number
  videoPaused: boolean
}

export function App() {
  const [video, setVideo] = useState<HTMLVideoElement | null>(null)
  const [mode, setMode] = useState<SubtitleRendererPreference>('libass')
  /** 用于验证「未定型 → 兼容层」这条分派规则 */
  const [complete, setComplete] = useState(true)
  const [status, setStatus] = useState<ProbeState | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  // 通过 ref 拿 video：React Compiler 不允许直接改 state 里的 DOM 节点
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const generatingRef = useRef(false)

  const track: SubtitleTrack = useMemo(
    () => ({
      cues: parseSubtitle(ASS, 'ass'),
      label: 'probe.ass',
      source: { text: ASS, format: 'ass' },
      sourceComplete: complete,
    }),
    [complete]
  )

  // 合成测试视频：1280×720、8s、红框 + 时间码
  useEffect(() => {
    const el = videoRef.current
    if (!el || generatingRef.current) return
    generatingRef.current = true
    void (async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 1280
      canvas.height = 720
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
          ctx.fillRect(0, 0, 1280, 720)
          ctx.strokeStyle = '#f85149'
          ctx.lineWidth = 6
          ctx.strokeRect(3, 3, 1274, 714)
          ctx.fillStyle = '#ffffff'
          ctx.font = '600 72px "Segoe UI", system-ui, sans-serif'
          ctx.textAlign = 'center'
          ctx.fillText(`${t.toFixed(2)}s`, 640, 340)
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
    return {
      mode,
      hasCanvas: Boolean(canvas),
      canvasRect:
        canvasBox && stageRect
          ? {
              x: Math.round(canvasBox.left - stageRect.left),
              y: Math.round(canvasBox.top - stageRect.top),
              w: Math.round(canvasBox.width),
              h: Math.round(canvasBox.height),
            }
          : null,
      hasCompatDom: Boolean(compat && compat.childElementCount > 0),
      currentTime: video?.currentTime ?? 0,
      videoPaused: video?.paused ?? true,
    }
  }, [mode, video])

  useEffect(() => {
    const timer = window.setInterval(() => setStatus(readState()), 500)
    return () => window.clearInterval(timer)
  }, [readState])

  useEffect(() => {
    // 自动化钩子（Playwright）：与 spike 页同风格
    ;(
      window as unknown as {
        __layerProbe: {
          setMode: (m: SubtitleRendererPreference) => void
          setComplete: (v: boolean) => void
          seek: (t: number) => void
          state: () => ProbeState
          ready: () => Promise<void>
        }
      }
    ).__layerProbe = {
      setMode,
      setComplete,
      seek: (t) => {
        if (video) video.currentTime = t
      },
      state: readState,
      ready: async () => {
        const el = video
        if (!el) throw new Error('no video')
        while (el.readyState < 2) await new Promise((r) => setTimeout(r, 50))
        await el.play().catch(() => undefined)
        el.pause()
        el.currentTime = 1
        await new Promise((r) => setTimeout(r, 1200))
      },
    }
  }, [readState, video])

  return (
    <div>
      <div className="stage" ref={stageRef}>
        <video
          ref={(el) => {
            videoRef.current = el
            setVideo(el)
          }}
          muted
          playsInline
        />
        <SubtitleLayer
          video={video}
          cues={track.cues}
          enabled
          fontScale={6}
          offset={0}
          track={track}
          trackKey={`probe:${complete}`}
          rendererPreference={mode}
        />
      </div>
      <div className="row">
        <button onClick={() => setMode('libass')}>libass</button>
        <button onClick={() => setMode('compat')}>兼容模式</button>
        <label>
          <input
            type="checkbox"
            checked={complete}
            onChange={(e) => setComplete(e.target.checked)}
          />{' '}
          sourceComplete
        </label>
        <span style={{ color: '#8b949e' }}>
          {video?.paused ? '已暂停' : '播放中'}
        </span>
      </div>
      <pre>{status ? JSON.stringify(status, null, 1) : '—'}</pre>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
