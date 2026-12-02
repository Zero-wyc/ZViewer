import { useCallback, useEffect, useRef, useState } from 'react'
import { loadLive2DEngine } from '../core/cubism-core'
import { Live2DRenderer } from '../core/live2d-renderer'

// 引擎与渲染器的生命周期
//
// 顺序是 canvas 节点出现 → 引擎加载 → 建 Application → 跟随尺寸 → 跟随 socket id，
// 全是副作用，与宿主的 UI 状态（菜单、弹窗、上传）无关

export interface UseLive2DEngineOptions {
  /** 本机 socket id，重连会换，本机模型的判定要跟着换 */
  localSid: string
  /** 本人模型切换了动作（动捕、待机），宿主负责广播给房间 */
  onLocalMotion?: (group: string, index: number) => void
  /** 某个模型加载失败 */
  onModelError?: (sid: string, reason: string) => void
  /** 某个模型进入/离开加载态 */
  onLoadingChange?: (sid: string, loading: boolean) => void
}

export interface Live2DEngineState {
  /** 画布容器 ref 回调，模型画在这里，节点可整体搬进全屏元素 */
  setCanvasEl: (el: HTMLDivElement | null) => void
  renderer: Live2DRenderer | null
  /** 引擎初始化失败原因，空串为正常 */
  error: string
}

export function useLive2DEngine({
  localSid,
  onLocalMotion,
  onModelError,
  onLoadingChange,
}: UseLive2DEngineOptions): Live2DEngineState {
  const [canvasEl, setCanvasEl] = useState<HTMLDivElement | null>(null)
  const [renderer, setRenderer] = useState<Live2DRenderer | null>(null)
  const [error, setError] = useState('')

  // 渲染器只创建一次，闭包拿不到新值，回调一律从 ref 转发；否则 socket 或
  // roomId 一变就得重建，WebGL 上下文与已解码贴图全部重来
  //
  // 每次渲染后覆盖，写入本身不触发渲染
  const sinkRef = useRef({
    localSid,
    onLocalMotion,
    onModelError,
    onLoadingChange,
  })
  useEffect(() => {
    sinkRef.current = {
      localSid,
      onLocalMotion,
      onModelError,
      onLoadingChange,
    }
  })

  useEffect(() => {
    if (!canvasEl) return
    let cancelled = false
    let instance: Live2DRenderer | null = null
    void (async () => {
      try {
        const engine = await loadLive2DEngine()
        if (cancelled) return
        instance = await Live2DRenderer.create({
          engine,
          mount: canvasEl,
          localSid: sinkRef.current.localSid,
          onLocalMotion: (group, index) =>
            sinkRef.current.onLocalMotion?.(group, index),
          onModelError: (sid, reason) =>
            sinkRef.current.onModelError?.(sid, reason),
          onLoadingChange: (sid, loading) =>
            sinkRef.current.onLoadingChange?.(sid, loading),
        })
        if (cancelled) {
          instance.destroy()
          return
        }
        instance.resize(canvasEl.clientWidth, canvasEl.clientHeight)
        setRenderer(instance)
      } catch (err) {
        // 必须让界面看到：这类失败多是环境问题（资源 404/502、WebGL 被禁用）
        console.warn('[live2d] 引擎初始化失败', err)
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }
    })()
    return () => {
      cancelled = true
      instance?.destroy()
      setRenderer(null)
    }
  }, [canvasEl])

  // 重连后 socket.id 会变，本机模型判定必须跟着换，否则动作同步会断
  useEffect(() => {
    if (!renderer) return
    renderer.setLocalSid(localSid)
  }, [renderer, localSid])

  // 全屏切换与窗口缩放会改容器尺寸，模型尺寸按视口高比例，不重算会变形糊掉
  useEffect(() => {
    if (!renderer || !canvasEl) return
    const observer = new ResizeObserver(() => {
      renderer.resize(canvasEl.clientWidth, canvasEl.clientHeight)
    })
    observer.observe(canvasEl)
    return () => observer.disconnect()
  }, [renderer, canvasEl])

  const attachCanvas = useCallback((el: HTMLDivElement | null) => {
    setCanvasEl(el)
  }, [])

  return { setCanvasEl: attachCanvas, renderer, error }
}
