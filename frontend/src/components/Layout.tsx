import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import { useThemeStore } from '@/store/themeStore'
import { useRoomStore } from '@/store/roomStore'
import { Header } from './Header'
import { InsecureContextBanner } from './InsecureContextBanner'
import { CommentFloatingWindow } from './CommentFloatingWindow'

export function Layout({ children }: { children: React.ReactNode }) {
  const location = useLocation()
  const {
    backgroundImage,
    backgroundBlur,
    listenTogetherBlur,
    backgroundOpacity,
    backgroundWhiteOverlay,
    backgroundBlackOverlay,
    backgroundPositionX,
    backgroundPositionY,
    backgroundScale,
    backgroundRotate,
    reducedMotion,
    disableHoverTransform,
  } = useThemeStore()
  // 一起听模式的背景模糊独立调节：仅听模式用 listenTogetherBlur，其余用 backgroundBlur
  const roomMode = useRoomStore((s) => s.mode)
  const effectiveBlur =
    roomMode === 'listen-together' ? listenTogetherBlur : backgroundBlur

  /**
   * 桌面端独立窗口（壳用 iframe 加载 ?desktopWindow=1 的面板页）
   * 评论窗与角色窗整页要透出桌面，body 的 surface 底色临时设为透明
   */
  const panelWindowPath =
    location.pathname.endsWith('/comments-window') ||
    location.pathname.endsWith('/live2d-window')
  /** 角色窗不画壁纸 */
  const characterWindowPath = location.pathname.endsWith('/live2d-window')
  const desktopCommentsShell =
    panelWindowPath &&
    new URLSearchParams(location.search).get('desktopWindow') === '1'
  /** 不画壁纸与遮罩：桌面壳里整窗透明，浏览器里留 body 的 surface 底色 */
  const hideWallpaper = desktopCommentsShell || characterWindowPath

  useEffect(() => {
    if (!desktopCommentsShell) return undefined
    const prevColor = document.body.style.backgroundColor
    document.body.style.backgroundColor = 'transparent'
    return () => {
      document.body.style.backgroundColor = prevColor
    }
  }, [desktopCommentsShell])

  // 挂到 document.body，使通过 portal 渲染的下拉、弹窗同样受控
  useEffect(() => {
    document.body.dataset.noHoverTransform = disableHoverTransform
      ? 'true'
      : 'false'
    return () => {
      delete document.body.dataset.noHoverTransform
    }
  }, [disableHoverTransform])

  return (
    <div
      className="relative flex min-h-screen flex-col"
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      style={{
        // 始终透明：由 body 的 surface 色作最终底色，背景图 div 绘制其上
        // 不透明会把背景图压住，glass-card 的 backdrop-filter 只能模糊到纯色
        backgroundColor: 'transparent',
        backgroundImage: 'none',
        color: 'var(--md-sys-color-on-surface)',
      }}
    >
      {/* 背景图片层：桌面端评论窗要透出桌面，整层不绘制 */}
      <div
        className="fixed inset-0 pointer-events-none"
        style={{
          display: hideWallpaper ? 'none' : undefined,
          zIndex: 0,
          backgroundImage: `url(${backgroundImage || '/Nacho3.jpg'})`,
          backgroundSize: 'cover',
          // 位置固定居中，偏移由 transform 控制：background-position 百分比在 cover 下某方向无溢出时无效
          backgroundPosition: 'center',
          filter: `blur(${effectiveBlur}px)`,
          opacity: backgroundImage
            ? backgroundOpacity
            : Math.min(backgroundOpacity, 0.85),
          // translate 在 scale/rotate 之前，避免缩放中心扩张吃掉偏移；百分比除以 2 限制最大偏移为 ±50%
          transform: `translate(${backgroundPositionX / 2}%, ${backgroundPositionY / 2}%) scale(${backgroundScale}) rotate(${backgroundRotate}deg)`,
        }}
      />

      {/* 白遮罩层：盖在背景图之上、内容层之下，强度 0 时不渲染 */}
      {!hideWallpaper && backgroundWhiteOverlay > 0 && (
        <div
          className="fixed inset-0 pointer-events-none"
          style={{
            zIndex: 0,
            backgroundColor: `rgba(255, 255, 255, ${backgroundWhiteOverlay})`,
          }}
        />
      )}
      {/* 黑遮罩层：强度 0 时不渲染，与白遮罩同时开启时白在下、黑在上 */}
      {!hideWallpaper && backgroundBlackOverlay > 0 && (
        <div
          className="fixed inset-0 pointer-events-none"
          style={{
            zIndex: 0,
            backgroundColor: `rgba(0, 0, 0, ${backgroundBlackOverlay})`,
          }}
        />
      )}

      {/* 内容层：z-auto 不创建层叠上下文，允许后代 glass-card 跨层采样背景图 */}
      <div className="relative z-auto flex flex-1 flex-col">
        {/* 独立窗口页不显示全局 Header，面板占满小窗 */}
        {!panelWindowPath && <Header />}
        <main key={location.pathname} className="flex flex-1 flex-col">
          {children}
        </main>
      </div>

      {/* HTTP 非安全上下文提示横幅 */}
      <InsecureContextBanner />

      {/* 评论悬浮窗：全局只挂一次，按 store 里的 roomId 显示 */}
      {!panelWindowPath && <CommentFloatingWindow />}
    </div>
  )
}
