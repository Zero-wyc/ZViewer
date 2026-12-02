import { useState, useRef, useEffect, useCallback } from 'react'
import { Download, Server, Languages } from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import { useLanguageStore } from '@/store/languageStore'
import { useRoomStore } from '@/store/roomStore'
import { useIsMobile } from '@/hooks/useMediaQuery'
import { message } from '@/components/ui/message'
import { cn } from '@/lib/utils'
import { useRoomExitGuard } from '@/hooks/useRoomExitGuard'
import { AnnouncementButton } from '@/components/Announcement'
import { ServerUrlModal } from '@/components/header/ServerUrlModal'
import { ThemeMenu } from '@/components/header/ThemeMenu'
import { UserMenu } from '@/components/header/UserMenu'
import { usePortalDropdown } from '@/components/header/usePortalDropdown'
import { t } from '@/i18n'

export function Header() {
  const {
    guardNavigate,
    confirmModal: exitGuardModal,
    needsGuard,
  } = useRoomExitGuard()
  const roomMode = useRoomStore((s) => s.mode)
  /** 一起听沉浸模式：顶栏默认隐藏，顶部横条触发显示 */
  const immersive = roomMode === 'listen-together'
  /** 鼠标悬停触发的显示状态 */
  const [hoverVisible, setHoverVisible] = useState(false)
  const { user, isAuthenticated } = useAuthStore()
  // 界面语言存 localStorage，顶栏按钮在中/英之间切换
  const language = useLanguageStore((s) => s.language)
  const setLanguage = useLanguageStore((s) => s.setLanguage)
  const englishUI = language === 'en-US'
  const toggleLanguage = () => setLanguage(englishUI ? 'zh-CN' : 'en-US')
  const isMobile = useIsMobile()
  // 两个下拉菜单共用同一套 portal 行为（定位 / 开合动画 / 外部点击收起）
  const {
    buttonRef: themeBtnRef,
    menuRef: themeMenuRef,
    open: themeOpen,
    closing: themeClosing,
    position: themeMenuPos,
    show: showThemeMenu,
    hide: hideThemeMenu,
  } = usePortalDropdown()
  const {
    buttonRef: userBtnRef,
    menuRef: userMenuRef,
    open: userOpen,
    closing: userClosing,
    position: userMenuPos,
    show: showUserMenu,
    hide: hideUserMenu,
    hideNow: closeUserMenuNow,
  } = usePortalDropdown()
  /** 自定义主题色编辑栏：默认收起，与自定义背景面板互斥 */
  const [customColorOpen, setCustomColorOpen] = useState(false)
  const [backgroundModalOpen, setBackgroundModalOpen] = useState(false)
  const [serverModalOpen, setServerModalOpen] = useState(false)
  /** 公告面板开闭，沉浸模式下锁定顶栏显隐 */
  const [announceOpen, setAnnounceOpen] = useState(false)

  // 任一菜单或弹窗打开时锁定顶栏，避免 portal 内容触发 mouseleave 把顶栏一起收走
  const menuLocked =
    themeOpen ||
    themeClosing ||
    userOpen ||
    userClosing ||
    backgroundModalOpen ||
    serverModalOpen ||
    announceOpen
  const headerShown = !immersive || hoverVisible || menuLocked

  // 菜单关闭后强制收起一次：锁定期间 mouseleave 被抑制，hoverVisible 会残留 true
  const wasMenuLockedRef = useRef(false)
  useEffect(() => {
    if (menuLocked) {
      wasMenuLockedRef.current = true
      return
    }
    if (wasMenuLockedRef.current) {
      wasMenuLockedRef.current = false
      setHoverVisible(false)
    }
  }, [menuLocked])

  const handleDownloadCli = useCallback(() => {
    const ua = navigator.userAgent.toLowerCase()
    const isWindows = /windows nt|win32|win64/.test(ua)
    const isMac = /macintosh|mac os x/.test(ua)
    const isLinux = /linux/.test(ua)
    if (isWindows) {
      const a = document.createElement('a')
      a.href = '/zviewer-cli-windows-amd64.exe'
      a.download = 'zviewer-cli-windows-amd64.exe'
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
    } else if (isMac || isLinux) {
      window.open(
        'https://github.com/Zero-wyc/ZViewerCLI',
        '_blank',
        'noopener,noreferrer'
      )
    } else {
      message.info(
        t('请前往 https://github.com/Zero-wyc/ZViewerCLI 下载对应版本 CLI')
      )
    }
  }, [])

  /** 打开主题菜单时同时收起两个侧栏 */
  const toggleThemeMenu = () => {
    if (themeOpen) {
      hideThemeMenu()
      return
    }
    showThemeMenu()
    setCustomColorOpen(false)
    setBackgroundModalOpen(false)
  }

  const toggleUserMenu = () => {
    if (userOpen) hideUserMenu()
    else showUserMenu()
  }

  return (
    <>
      {/* 沉浸模式触发横条：z-[39] 低于播放器覆盖层（z-40），播放页打开时被盖住 */}
      {immersive && !headerShown && (
        <button
          type="button"
          aria-label={t('显示顶栏')}
          className="fixed left-1/2 top-0 z-[39] h-1.5 w-36 -translate-x-1/2 rounded-b-[4px] transition-all duration-300 hover:h-2"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-on-surface) 25%, transparent)',
          }}
          onMouseEnter={() => setHoverVisible(true)}
          onClick={() => setHoverVisible(true)}
        />
      )}
      <header
        className={cn(
          'glass fixed top-0 left-0 right-0 z-50 flex items-center justify-between px-4 py-3 transition-transform duration-300 ease-[cubic-bezier(0.14,0.91,0.58,1)]',
          immersive && !headerShown && '-translate-y-full'
        )}
        style={
          {
            // 玻璃面文字色按含玻璃层的背景判定（ThemeProvider 注入 --lt-glass-*），不跟随壁纸级切换
            '--md-sys-color-on-surface': 'var(--lt-glass-on-surface)',
            '--md-sys-color-on-surface-variant':
              'var(--lt-glass-on-surface-variant)',
            '--md-sys-color-outline': 'var(--lt-glass-outline)',
            '--md-sys-color-outline-variant': 'var(--lt-glass-outline-variant)',
          } as React.CSSProperties
        }
        onMouseEnter={() => setHoverVisible(true)}
        onMouseLeave={() => {
          if (!menuLocked) setHoverVisible(false)
        }}
      >
        <button
          onClick={() => guardNavigate('/')}
          className="relative z-50 flex items-center gap-2 cursor-pointer"
        >
          <img
            src="/favicon.jpg"
            alt="ZViewer"
            className="w-8 h-8 rounded-[var(--md-sys-shape-corner)] object-cover"
          />
          <span className="font-semibold text-base text-[var(--md-sys-color-on-surface)]">
            ZViewer
          </span>
        </button>

        <div className="flex items-center gap-1.5">
          {/* 公告按钮（含首次启动/版本更新自动弹出逻辑） */}
          <AnnouncementButton onOpenChange={setAnnounceOpen} />
          {/* 手机端不支持 CLI 代理，不显示下载入口 */}
          {!isMobile && (
            <button
              type="button"
              onClick={handleDownloadCli}
              className="p-2 rounded-[var(--md-sys-shape-corner)] transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] bg-[var(--glass-bg)] text-[var(--md-sys-color-on-surface)] hover:bg-[var(--md-sys-color-surface-container-highest)]"
              style={{
                border: '1px solid var(--md-sys-color-outline)',
              }}
              title={t('下载 CLI 高画质代理')}
            >
              <Download className="w-4 h-4" />
            </button>
          )}

          <button
            type="button"
            onClick={() => setServerModalOpen(true)}
            className="p-2 rounded-[var(--md-sys-shape-corner)] transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] bg-[var(--glass-bg)] text-[var(--md-sys-color-on-surface)] hover:bg-[var(--md-sys-color-surface-container-highest)]"
            style={{
              border: '1px solid var(--md-sys-color-outline)',
            }}
            title={t('自定义后端地址')}
          >
            <Server className="w-4 h-4" />
          </button>

          <ThemeMenu
            open={themeOpen}
            closing={themeClosing}
            position={themeMenuPos}
            buttonRef={themeBtnRef}
            menuRef={themeMenuRef}
            onToggle={toggleThemeMenu}
            customColorOpen={customColorOpen}
            setCustomColorOpen={setCustomColorOpen}
            backgroundOpen={backgroundModalOpen}
            setBackgroundOpen={setBackgroundModalOpen}
          />

          {/* 界面语言：点一下在中/英之间切换 */}
          <button
            type="button"
            onClick={toggleLanguage}
            className="p-2 rounded-[var(--md-sys-shape-corner)] transition-all duration-200 hover:scale-[1.02] active:scale-[0.98] bg-[var(--glass-bg)] text-[var(--md-sys-color-on-surface)] hover:bg-[var(--md-sys-color-surface-container-highest)]"
            style={{
              border: '1px solid var(--md-sys-color-outline)',
            }}
            title={t('界面语言')}
            aria-label={t('界面语言')}
          >
            <Languages className="w-4 h-4" />
          </button>

          {isAuthenticated && user && (
            <UserMenu
              user={user}
              open={userOpen}
              closing={userClosing}
              position={userMenuPos}
              buttonRef={userBtnRef}
              menuRef={userMenuRef}
              onToggle={toggleUserMenu}
              onCloseNow={closeUserMenuNow}
              needsGuard={needsGuard}
              guardNavigate={guardNavigate}
            />
          )}
        </div>
      </header>

      {/* 顶部占位避免内容被 fixed header 遮挡；沉浸模式顶栏悬浮，不占位 */}
      {!immersive && <div style={{ height: '64px' }} />}

      {serverModalOpen && (
        <ServerUrlModal onClose={() => setServerModalOpen(false)} />
      )}

      {/* 离开房间确认对话框 */}
      {exitGuardModal}
    </>
  )
}
