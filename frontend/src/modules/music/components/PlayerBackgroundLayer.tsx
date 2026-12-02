/**
 * 播放页背景层：封面毛玻璃、上一首封面快照、视频背景、压暗与纯净模式点按层
 * 切歌时快照上一首封面交叉溶解，盖住视频未就绪的空档；
 * 纯净模式把视频提升为 fixed，元素不重挂以免播放流中断
 */
import { useState } from 'react'
import type { CSSProperties, MouseEvent, RefObject } from 'react'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

export interface PlayerBackgroundLayerProps {
  /** 当前曲目封面（无封面时不渲染封面层） */
  cover?: string
  /** 封面层 key：切歌重挂触发淡入 */
  songId?: number
  /** 封面模糊半径（px；毛玻璃关闭时为 0） */
  coverBlurPx: number
  /** 背景视频源 URL（null = 当前曲目无关联视频） */
  videoUrl: string | null
  /** 视频画面适配方式 */
  videoFit: 'contain' | 'cover' | 'fill'
  /** 视频背景模糊半径（px） */
  videoBlurLevel: number
  /** 由 useBackgroundVideoSync 持有 */
  videoRef: RefObject<HTMLVideoElement | null>
  /** 背景 video 事件接线 */
  videoHandlers: {
    onLoadedMetadata: () => void
    onCanPlay: () => void
    onPlaying: () => void
  }
  /** 视频画面是否已可显现（首帧可播） */
  videoVisible: boolean
  /** 背景压暗百分比（0-100） */
  bgDim: number
  /** 纯净模式（背景视频沉浸） */
  immersive: boolean
  /** 纯净模式点按层回调（单击播放/暂停，双击退出） */
  onImmersiveTap: (e: MouseEvent) => void
}

export function PlayerBackgroundLayer({
  cover,
  songId,
  coverBlurPx,
  videoUrl,
  videoFit,
  videoBlurLevel,
  videoRef,
  videoHandlers,
  videoVisible,
  bgDim,
  immersive,
  onImmersiveTap,
}: PlayerBackgroundLayerProps) {
  // 切歌快照上一首封面，0.9s 淡出后卸载，与新封面淡入交叠
  const [coverFade, setCoverFade] = useState<string | null>(null)
  const [lastRenderCover, setLastRenderCover] = useState<string | null>(
    cover ?? null
  )
  if ((cover ?? null) !== lastRenderCover) {
    setLastRenderCover(cover ?? null)
    if (lastRenderCover) {
      setCoverFade(lastRenderCover)
    }
  }

  return (
    <>
      {/* 封面背景：模糊度随设置注入，切歌时淡入 */}
      {cover && (
        <div
          key={songId}
          className="lt-cover-backdrop zen-cover-fade pointer-events-none absolute -left-[10%] -top-[10%] z-0 h-[120%] w-[120%] overflow-hidden"
          style={
            {
              '--cover-blur': `${coverBlurPx}px`,
            } as CSSProperties
          }
          aria-hidden="true"
        >
          <img
            src={cover}
            alt=""
            className="h-full w-full object-cover"
            style={{ transform: 'scale(1.08)' }}
            onError={(e) => {
              e.currentTarget.parentElement?.style.setProperty(
                'display',
                'none'
              )
            }}
          />
          <div className="absolute inset-0 bg-[color-mix(in_srgb,var(--md-sys-color-surface)_30%,transparent)]" />
        </div>
      )}

      {/* 上一首封面快照：0.9s 淡出后卸载，盖住视频未就绪的空档 */}
      {coverFade && (
        <div
          key={coverFade}
          className="lt-cover-backdrop zen-cover-fade-out pointer-events-none absolute -left-[10%] -top-[10%] z-0 h-[120%] w-[120%] overflow-hidden"
          style={
            {
              '--cover-blur': `${coverBlurPx}px`,
            } as CSSProperties
          }
          aria-hidden="true"
          onAnimationEnd={() => setCoverFade(null)}
        >
          <img
            src={coverFade}
            alt=""
            className="h-full w-full object-cover"
            style={{ transform: 'scale(1.08)' }}
          />
          <div className="absolute inset-0 bg-[color-mix(in_srgb,var(--md-sys-color-surface)_30%,transparent)]" />
        </div>
      )}

      {/* 视频背景：静音铺满，未就绪时露出封面；纯净模式提升为 fixed，元素不重挂 */}
      {videoUrl && (
        <>
          {/* contain 黑边填充：放大模糊封面铺底，避免黑边 */}
          {videoFit === 'contain' && (
            <div
              aria-hidden="true"
              className={cn(
                'pointer-events-none overflow-hidden',
                immersive ? 'fixed inset-0 z-[70]' : 'absolute inset-0 z-0'
              )}
            >
              {cover && (
                <img
                  src={cover}
                  alt=""
                  className="h-full w-full scale-125 object-cover"
                  style={{
                    filter: 'blur(60px) brightness(0.75) saturate(120%)',
                  }}
                />
              )}
            </div>
          )}
          {/* 首帧可播前保持透明，就绪后淡入；视频不接收指针事件，点击穿透到点按层 */}
          <video
            ref={videoRef}
            muted
            playsInline
            autoPlay
            loop
            onLoadedMetadata={videoHandlers.onLoadedMetadata}
            onCanPlay={videoHandlers.onCanPlay}
            onPlaying={videoHandlers.onPlaying}
            className={cn(
              'pointer-events-none h-full w-full',
              videoFit === 'cover'
                ? 'object-cover'
                : videoFit === 'fill'
                  ? 'object-fill'
                  : 'object-contain',
              immersive ? 'fixed inset-0 z-[70]' : 'absolute inset-0 z-0'
            )}
            style={{
              opacity: videoVisible ? 1 : 0,
              transition: 'opacity 0.9s ease',
              // 模糊边缘会羽化露出底层，放大 10% 裁掉羽化边；contain 模式无影响
              ...(videoBlurLevel > 0
                ? {
                    filter: `blur(${videoBlurLevel}px)`,
                    transform: 'scale(1.1)',
                  }
                : {}),
            }}
          />
        </>
      )}

      {/* 背景压暗：遮罩在背景之上、内容之下；纯净模式另在 fixed 视频上叠加 */}
      {bgDim > 0 && !immersive && (
        <div
          aria-hidden="true"
          className="zen-cover-fade pointer-events-none absolute inset-0 z-0"
          style={{ backgroundColor: '#000', opacity: bgDim / 100 }}
        />
      )}

      {/* 纯净模式点按层：单击切播放暂停，双击退出（Esc 亦可） */}
      {immersive && (
        <>
          <button
            type="button"
            aria-label={t('单击切换播放/暂停，双击退出纯净模式')}
            onClick={onImmersiveTap}
            className="fixed inset-0 z-[65] cursor-pointer"
          />
          {/* 纯净模式压暗：叠在 fixed 视频之上 */}
          {bgDim > 0 && (
            <div
              aria-hidden="true"
              className="pointer-events-none fixed inset-0 z-[72]"
              style={{ backgroundColor: '#000', opacity: bgDim / 100 }}
            />
          )}
        </>
      )}
    </>
  )
}
