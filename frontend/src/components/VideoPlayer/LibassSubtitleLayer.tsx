/**
 * libass（JASSUB）渲染层。
 *
 * 只负责「把一份 ASS 脚本挂到 video 上」这一件事，轨道选择/降级由
 * `SubtitleLayer` 决定。三个来自 P0 实测的硬性约束（见
 * docs/spike-libass-findings.md）：
 *
 *  1. `await instance.ready` 之后 `instance.renderer` 仍可能未就绪
 *     → 调任何 renderer 方法前先轮询（`waitForRenderer`）。
 *  2. 暂停时 rVFC 不会出帧 → 设完轨道/尺寸要主动 `resize(true)` 重绘。
 *  3. 没有字体不是「豆腐块」而是整片不渲染 → 字体注入失败必须上报降级。
 */
import { useEffect, useRef, useState } from 'react'
import type JASSUB from 'jassub'
import workerUrl from 'jassub/dist/worker/worker.js?worker&url'
import modernWasmUrl from 'jassub/dist/wasm/jassub-worker-modern.wasm?url'
import modernWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker-modern.js?url'
import legacyWasmUrl from 'jassub/dist/wasm/jassub-worker.wasm?url'
import legacyWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker.js?url'

/**
 * 内置字幕字体。
 *
 * libass 在 wasm 里拿不到系统字体，字体缺失时是**整片不渲染**（不是豆腐块），
 * 所以必须随包带一份。这里用 Noto Sans SC Regular 子集（GB2312 全字集，
 * 1.45MB woff2，OFL 1.1，见同目录 OFL-NotoSansSC.txt），
 * 由 `frontend/scripts/build-subtitle-font.py` 生成，别手工替换成完整字库。
 */
const SUBTITLE_FONT_URL = '/fonts/NotoSansSC-Regular.subset.woff2'
const SUBTITLE_FONT_FAMILY = 'Noto Sans SC'
/**
 * 兜底字体。
 *
 * 万一个别环境解不了 woff2（CFF 外包一层 brotli），退回界面已有的思源黑体 Bold——
 * 它在 P0 验证里已确认可用。只在首选失败时才会真正下载这个 6.2MB 文件。
 */
const FALLBACK_FONT_URL = '/fonts/SourceHanSansCN-Bold.woff2'
/** 初始化总超时：wasm 2MB，慢网也要给足 */
const INIT_TIMEOUT_MS = 15000
/** renderer 就绪轮询上限（P0 实测 ready 与 renderer 赋值不同步） */
const RENDERER_TIMEOUT_MS = 4000

interface LibassSubtitleLayerProps {
  video: HTMLVideoElement | null
  /** 完整 ASS 脚本 */
  source: string
  /** 轨道标识：变化即重建实例 */
  trackKey: string
  /** 字幕时间偏移（秒，正值延迟显示） */
  offset: number
  onReady?: () => void
  /** 不可用原因（timeout / renderer / font / 异常信息），调用方据此回退兼容模式 */
  onUnavailable?: (reason: string) => void
}

/** 轮询等待 renderer 代理可用 */
async function waitForRenderer(
  instance: JASSUB,
  timeoutMs: number
): Promise<boolean> {
  const start = performance.now()
  const ready = () =>
    Boolean((instance as unknown as { renderer?: unknown }).renderer)
  while (performance.now() - start < timeoutMs) {
    if (ready()) return true
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  return false
}

/**
 * 强制重绘一次当前时刻的字幕。
 *
 * 两个坑叠在一起：
 *
 * 1. `resize(true)` **只在已经收到过帧回调时才重绘**（内部判 `_lastDemandTime`）。
 *    视频暂停且尚未出过帧时（例如进房时房主就是暂停状态），那次 resize 是空操作，
 *    画布一直是空的——只要不点播放就永远没有字幕。
 * 2. rVFC 只在「有新帧呈现」时触发，暂停时不会自己再来一次。
 *
 * 因此这里优先 `manualRender`：它会把 mediaTime 写进 `_lastDemandTime` 再走同一条
 * 绘制链路，等于「手动喂一帧」，暂停状态也能立刻出字。
 */
async function repaint(
  instance: JASSUB,
  video: HTMLVideoElement
): Promise<void> {
  try {
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      await instance.manualRender(
        {
          mediaTime: video.currentTime,
          width: video.videoWidth,
          height: video.videoHeight,
          expectedDisplayTime: performance.now(),
        },
        true
      )
      return
    }
    // 元数据都没到（videoWidth=0）：先按容器尺寸对齐，等 loadedmetadata 后的
    // rVFC 自然会画第一帧
    await instance.resize(true)
  } catch {
    // 忽略：播放开始后 rVFC 会正常重绘
  }
}

/**
 * 把 canvas 放到「视频之上、弹幕/控制条之下」。
 *
 * 关键：**不能写死 z-index 1**。ArtPlayer 给 `<video>` 设了 `z-index: 10`
 * （poster 11 / 原生字幕 20 / 弹幕 30 / layers 40 / 控制条 60），
 * 画布写死 1 会被视频整块盖住——表现为「字幕挂上了但一个字都看不到」，
 * 而探针页里 video 没有 z-index，所以这条一直没暴露。
 *
 * 跟随视频的层级抬一档即落在 video(10) 与弹幕(30) 之间；不在 ArtPlayer 里
 * （video 为 `z-index: auto`）时退回 1。
 */
function raiseCanvasUnderLayers(video: HTMLVideoElement): void {
  const parent = video.parentElement
  if (!parent) return
  const videoZ = Number.parseInt(getComputedStyle(video).zIndex, 10)
  const stack = Number.isFinite(videoZ) ? videoZ + 1 : 1
  for (const canvas of parent.querySelectorAll<HTMLCanvasElement>(
    'canvas.JASSUB'
  ))
    canvas.style.zIndex = String(stack)
}

export function LibassSubtitleLayer({
  video,
  source,
  trackKey,
  offset,
  onReady,
  onUnavailable,
}: LibassSubtitleLayerProps) {
  const instanceRef = useRef<JASSUB | null>(null)
  const [ready, setReady] = useState(false)
  // 回调/偏移放 ref：它们变化不该导致实例重建（偏移另有 effect 实时同步）
  const onReadyRef = useRef(onReady)
  const onUnavailableRef = useRef(onUnavailable)
  const offsetRef = useRef(offset)
  useEffect(() => {
    onReadyRef.current = onReady
    onUnavailableRef.current = onUnavailable
    offsetRef.current = offset
  }, [onReady, onUnavailable, offset])

  useEffect(() => {
    if (!video || !source) return
    let cancelled = false
    let instance: JASSUB | null = null
    const timeoutId = window.setTimeout(
      () => onUnavailableRef.current?.('timeout'),
      INIT_TIMEOUT_MS
    )

    const fail = (reason: string) => {
      if (cancelled) return
      cancelled = true
      onUnavailableRef.current?.(reason)
    }

    void (async () => {
      try {
        const { default: JASSUBClass } = await import('jassub')
        if (cancelled) return
        instance = new JASSUBClass({
          video,
          subContent: source,
          workerUrl,
          wasmUrl: legacyWasmUrl,
          modernWasmUrl,
          wasmWorkerUrl: legacyWasmWorkerUrl,
          modernWasmWorkerUrl,
          // 不弹系统字体授权面板：桌面端会打断播放
          queryFonts: false,
          defaultFont: SUBTITLE_FONT_FAMILY,
          // 4K 片源按 1080p 渲染，省 GPU/内存（libass 会等比缩放）
          maxRenderHeight: 1080,
          prescaleFactor: 1,
          timeOffset: -offsetRef.current,
        })
        instanceRef.current = instance
        await instance.ready
        if (cancelled) return

        if (!(await waitForRenderer(instance, RENDERER_TIMEOUT_MS))) {
          fail('renderer')
          return
        }
        // 首选 Noto 子集；失败再试思源黑体（部分老 WebView 的 woff2 解码不稳）
        let fontOk = await instance.renderer.addFonts([SUBTITLE_FONT_URL])
        if (!fontOk) {
          fontOk = await instance.renderer.addFonts([FALLBACK_FONT_URL])
        }
        if (!fontOk) {
          fail('font')
          return
        }
        if (cancelled) return

        raiseCanvasUnderLayers(video)
        await instance.renderer.setTrack(source)
        await repaint(instance, video)
        // 打标记：证明「挂载时就已主动画过一帧」。暂停进房时如果不走 manualRender，
        // 画布会一直是空的，而 DOM 上没有任何其它痕迹可查（探针/线上排障都靠它）。
        video.parentElement
          ?.querySelector<HTMLCanvasElement>('canvas.JASSUB')
          ?.setAttribute('data-zviewer-primed', '1')
        window.clearTimeout(timeoutId)
        if (!cancelled) {
          setReady(true)
          onReadyRef.current?.()
        }
      } catch (err) {
        window.clearTimeout(timeoutId)
        fail(err instanceof Error ? err.message : String(err))
      }
    })()

    return () => {
      window.clearTimeout(timeoutId)
      cancelled = true
      setReady(false)
      const current = instanceRef.current
      instanceRef.current = null
      if (current) void current.destroy().catch(() => undefined)
    }
    // trackKey 变化即重建；source 对同一条轨道不变，但一并入依赖以保持闭包完整
  }, [video, trackKey, source])

  // 时间偏移：符号与产品相反（JASSUB 渲染 mediaTime + timeOffset）
  useEffect(() => {
    if (instanceRef.current) instanceRef.current.timeOffset = -offset
  }, [offset, ready])

  return null
}
