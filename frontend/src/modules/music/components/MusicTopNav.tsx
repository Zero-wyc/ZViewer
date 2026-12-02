import { neteaseImageUrl, fallbackNcmAvatar } from '../utils/neteaseImage'
/**
 * 顶部导航：左搜索框、中导航链接、右账户菜单；两侧定宽 224px 保证导航居中
 * 空输入展示热搜榜（单次缓存），输入 220ms 防抖后并发三源建议去重；
 * ↑↓ 循环高亮、Enter 选中或直接搜索，中文输入法组合态忽略
 * 折叠态把网易云四分区并入单按钮，两种排版由 musicNavCollapsed 持久化
 * 账户菜单含房间模式分组（房主可切、观众只读）与登录入口
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  ChevronDown,
  FoldVertical,
  LogIn,
  LogOut,
  Search,
  Settings,
  UnfoldVertical,
  User,
  X,
} from 'lucide-react'
import { apiGet, apiPost } from '../musicApi'
import { useMusicStore } from '../store'
import { useMusicSettingsStore } from '../store-settings'
import type { MusicPage } from '../store'
import { useRoomStore, type RoomMode } from '@/store/roomStore'
import {
  MODE_LABELS,
  MODE_ORDER,
} from '@/modules/room/components/useRoomModeSwitch'
import { useIsMobile } from '@/hooks/useMediaQuery'
import { cn } from '@/lib/utils'
import { ncmVipLabel } from '../hooks/useNcmLogin'
import { t } from '@/i18n'

/** 房间模式分组状态，由 MusicAppShell 透传 */
export interface RoomModeMenuState {
  /** 房主可切换模式；观众只读展示当前模式 */
  isHost: boolean
  /** 模式切换回调，由页面级 useRoomModeSwitch 提供 */
  onSwitch?: (mode: RoomMode) => void
  /** 切换进行中：模式选项禁用 */
  isSwitching?: boolean
}

export interface MusicTopNavProps {
  /** 房主侧菜单显示 VIP 登录提示 */
  isHost: boolean
  /** 房间内提供；独立音乐页不传则隐藏该分组 */
  roomModeMenu?: RoomModeMenuState
}

/** 菜单当前项方块指示尺寸 */
const MODE_MARKER = 'h-1 w-1'

/** 菜单项交错入场：逐项 +40ms */
const ITEM_DELAY_STEP = 40

/** 顶栏下划线宽度，14×2px 短条居中于当前页按钮 */
const TRACKER_WIDTH = 14

/** 导航链接定义 */
const NAV_ITEMS: Array<{ key: MusicPage; label: string }> = [
  { key: 'home', label: '首页' },
  { key: 'fm', label: '私人漫游' },
  { key: 'cloud', label: '云盘' },
  { key: 'mymusic', label: '我的音乐' },
  { key: 'bilibili', label: '哔哩哔哩' },
]

/** 折叠态「网易云音乐」面板项，不含 B站 */
const NCM_NAV_ITEMS = NAV_ITEMS.filter((it) => it.key !== 'bilibili')

/** 折叠态网易云按钮的激活判定 */
const NCM_NAV_KEYS = new Set(NCM_NAV_ITEMS.map((it) => it.key))

/** 下拉面板四角框线位置 */
const PANEL_CORNERS = [
  'left-[3px] top-[3px] border-l border-t',
  'right-[3px] top-[3px] border-r border-t',
  'right-[3px] bottom-[3px] border-r border-b',
  'left-[3px] bottom-[3px] border-l border-b',
] as const

export function MusicTopNav({ isHost, roomModeMenu }: MusicTopNavProps) {
  const page = useMusicStore((s) => s.page)
  const setPage = useMusicStore((s) => s.setPage)
  const setSearchKeywords = useMusicStore((s) => s.setSearchKeywords)
  const setBiliSearchKeyword = useMusicStore((s) => s.setBiliSearchKeyword)
  const setLoginModalOpen = useMusicStore((s) => s.setLoginModalOpen)
  const loginStatus = useMusicStore((s) => s.loginStatus)
  /** 当前房间模式 */
  const roomMode = useRoomStore((s) => s.mode)

  /** 房主切模式；观众只读 */
  const handleMenuModeSwitch = (mode: RoomMode) => {
    if (!roomModeMenu?.isHost || roomModeMenu.isSwitching) return
    setMenuOpen(false)
    if (mode === roomMode) return
    roomModeMenu.onSwitch?.(mode)
  }

  /** 本地输入，回车才写 store */
  const [keyword, setKeyword] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  /** 折叠态：网易云四分区合并为单按钮 */
  const navCollapsed = useMusicSettingsStore((s) => s.musicNavCollapsed)
  const setMusicSettings = useMusicSettingsStore((s) => s.set)
  const [ncmMenuOpen, setNcmMenuOpen] = useState(false)
  /** 搜索联想条数上限 */
  const searchAssistLimit = useMusicSettingsStore((s) => s.searchAssistLimit)
  const [focused, setFocused] = useState(false)
  /** 默认隐藏，鼠标移入左侧悬停区才显示 */
  const [searchVisible, setSearchVisible] = useState(false)
  /** 触屏无 hover，点击图标唤出全宽搜索层 */
  const isMobile = useIsMobile()
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false)
  const [assistItems, setAssistItems] = useState<string[]>([])
  /** 空输入为热搜榜，有输入为建议 */
  const [assistMode, setAssistMode] = useState<'hot' | 'suggest'>('hot')
  const [assistLoading, setAssistLoading] = useState(false)
  /** 高亮条目下标，-1 为无 */
  const [activeIndex, setActiveIndex] = useState(-1)
  /** 组合态期间忽略方向键与回车 */
  const [isComposing, setIsComposing] = useState(false)
  /** 热榜单次加载缓存 */
  const hotCacheRef = useRef<string[] | null>(null)
  /** 建议请求竞态序号（过期响应丢弃） */
  const requestSeqRef = useRef(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const assistBodyRef = useRef<HTMLDivElement | null>(null)

  // 点击外部关闭账户菜单
  useEffect(() => {
    if (!menuOpen) return
    const close = () => setMenuOpen(false)
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [menuOpen])

  // 点击外部关闭分区面板
  useEffect(() => {
    if (!ncmMenuOpen) return
    const close = () => setNcmMenuOpen(false)
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [ncmMenuOpen])

  // 折叠态默认落「我的音乐」：仅在首页是回退值时改写一次，用户明确停留的分区不动
  const ncmDefaultAppliedRef = useRef(false)
  useEffect(() => {
    if (ncmDefaultAppliedRef.current) return
    ncmDefaultAppliedRef.current = true
    if (navCollapsed && page === 'home') setPage('mymusic')
  }, [navCollapsed, page, setPage])

  const navRef = useRef<HTMLElement | null>(null)
  /** 折叠态两个按钮，下划线定位目标 */
  const ncmButtonRef = useRef<HTMLButtonElement | null>(null)
  const biliButtonRef = useRef<HTMLButtonElement | null>(null)
  /** 展开态按钮，按页面 key 索引 */
  const navItemRefs = useRef<
    Partial<Record<MusicPage, HTMLButtonElement | null>>
  >({})
  const [trackerLeft, setTrackerLeft] = useState(0)
  const [trackerVisible, setTrackerVisible] = useState(false)
  /** 最新的位置计算函数，供布局变化监听直调 */
  const computeTrackerRef = useRef<() => void>(() => {})

  /** 当前页按钮；无对应按钮时下划线隐藏 */
  const resolveActiveNavEl = (): HTMLElement | null => {
    if (navCollapsed) {
      if (NCM_NAV_KEYS.has(page)) return ncmButtonRef.current
      if (page === 'bilibili') return biliButtonRef.current
      return null
    }
    return navItemRefs.current[page] ?? null
  }

  // 每次渲染后计算位置，下一帧二次校准字体加载 / 过渡造成的偏移
  useLayoutEffect(() => {
    const compute = () => {
      const container = navRef.current
      const el = resolveActiveNavEl()
      if (
        !container ||
        !el ||
        container.getClientRects().length === 0 ||
        el.getClientRects().length === 0
      ) {
        setTrackerVisible(false)
        return
      }
      const elRect = el.getBoundingClientRect()
      const cRect = container.getBoundingClientRect()
      const left = elRect.left - cRect.left + (elRect.width - TRACKER_WIDTH) / 2
      setTrackerLeft(Math.max(0, Math.round(left)))
      setTrackerVisible(true)
    }
    computeTrackerRef.current = compute
    compute()
    const raf = requestAnimationFrame(compute)
    return () => cancelAnimationFrame(raf)
  })

  // 外部布局变化（resize / ResizeObserver / 字体加载）时重新定位
  useEffect(() => {
    const container = navRef.current
    if (!container) return
    const tick = () => computeTrackerRef.current()
    const ro = new ResizeObserver(tick)
    ro.observe(container)
    window.addEventListener('resize', tick)
    let cancelled = false
    void document.fonts?.ready
      .then(() => {
        if (!cancelled) tick()
      })
      .catch(() => {})
    return () => {
      cancelled = true
      ro.disconnect()
      window.removeEventListener('resize', tick)
    }
  }, [])

  /** 热搜榜拉取，单次缓存 */
  const loadHotList = useCallback(async () => {
    if (hotCacheRef.current) {
      setAssistMode('hot')
      setAssistItems(hotCacheRef.current.slice(0, searchAssistLimit))
      setAssistLoading(false)
      return
    }
    setAssistLoading(true)
    try {
      const { data } = await apiGet<{
        data?: Array<{ searchWord?: string }>
      }>(`/api/music/ncm/search/hot/detail?timestamp=${Date.now()}`)
      const words = (Array.isArray(data?.data) ? data.data : [])
        .map((item) =>
          typeof item.searchWord === 'string' ? item.searchWord.trim() : ''
        )
        .filter(Boolean)
      hotCacheRef.current = words
      setAssistItems(words.slice(0, searchAssistLimit))
      setAssistMode('hot')
    } catch {
      setAssistItems([])
    } finally {
      setAssistLoading(false)
    }
  }, [searchAssistLimit])

  /** 三源并发拉建议，按 mobile、pc、web 顺序去重 */
  const loadSuggestList = useCallback(
    async (kw: string) => {
      const seq = ++requestSeqRef.current
      setAssistLoading(true)
      const encoded = encodeURIComponent(kw)
      const [mobile, pc, web] = await Promise.allSettled([
        apiGet<{ result?: { allMatch?: Array<{ keyword?: string }> } }>(
          `/api/music/ncm/search/suggest?keywords=${encoded}&type=mobile&timestamp=${Date.now()}`
        ),
        apiGet<{ data?: { suggests?: Array<{ keyword?: string }> } }>(
          `/api/music/ncm/search/suggest/pc?keyword=${encoded}&timestamp=${Date.now()}`
        ),
        apiGet<{ result?: { allMatch?: Array<{ keyword?: string }> } }>(
          `/api/music/ncm/search/suggest?keywords=${encoded}&type=web&timestamp=${Date.now()}`
        ),
      ])
      // 竞态保护：只接受最新一次请求的结果
      if (seq !== requestSeqRef.current) return
      const merged: string[] = []
      const seen = new Set<string>()
      const push = (item: { keyword?: string } | undefined) => {
        const word = item?.keyword?.trim()
        if (!word || merged.length >= searchAssistLimit) return
        const key = word.toLowerCase()
        if (seen.has(key)) return
        seen.add(key)
        merged.push(word)
      }
      if (mobile.status === 'fulfilled')
        (mobile.value.data?.result?.allMatch ?? []).forEach(push)
      if (pc.status === 'fulfilled')
        (pc.value.data?.data?.suggests ?? []).forEach(push)
      if (web.status === 'fulfilled')
        (web.value.data?.result?.allMatch ?? []).forEach(push)
      setAssistItems(merged)
      setAssistMode('suggest')
      setAssistLoading(false)
    },
    [searchAssistLimit]
  )

  // 输入 220ms 防抖后拉建议；清空输入取消在途请求并回退热榜
  useEffect(() => {
    const kw = keyword.trim()
    if (!kw) {
      requestSeqRef.current++
      return
    }
    const timer = setTimeout(() => {
      void loadSuggestList(kw)
    }, 220)
    return () => clearTimeout(timer)
  }, [keyword, loadSuggestList])

  // 高亮项滚动跟随
  useEffect(() => {
    if (activeIndex < 0) return
    assistBodyRef.current
      ?.querySelector<HTMLElement>(`[data-assist-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  /** 空输入拉热榜、有输入刷新建议；B站页不展示（热榜/建议是网易云词） */
  const handleSearchFocus = () => {
    setFocused(true)
    setActiveIndex(-1)
    if (page === 'bilibili') return
    const kw = keyword.trim()
    if (kw) void loadSuggestList(kw)
    else void loadHotList()
  }

  /** 收起面板与高亮；手机端搜索层由关闭按钮控制，避免点建议误关 */
  const handleSearchBlur = () => {
    setFocused(false)
    setActiveIndex(-1)
    if (!isMobile) setSearchVisible(false)
  }

  /** 搜索：写入关键词并跳搜索页；B站页写入 biliSearchKeyword，不跳网易云搜索页；手机端搜索完成收起 */
  const runSearch = (kw: string) => {
    const value = kw.trim()
    if (!value) return
    setKeyword(value)
    if (page === 'bilibili') {
      setBiliSearchKeyword(value)
      searchInputRef.current?.blur()
      setMobileSearchOpen(false)
      return
    }
    setSearchKeywords(value)
    setPage('search')
    searchInputRef.current?.blur()
    setMobileSearchOpen(false)
  }

  /** ↑↓ 循环高亮，Enter 选中或直接搜索，输入法组合态忽略 */
  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposing || e.nativeEvent.isComposing) return
    const count = assistItems.length
    if (e.key === 'ArrowDown' && count > 0) {
      e.preventDefault()
      setActiveIndex((i) => (i + 1) % count)
    } else if (e.key === 'ArrowUp' && count > 0) {
      e.preventDefault()
      setActiveIndex((i) => (i - 1 + count) % count)
    } else if (e.key === 'Enter') {
      const target =
        activeIndex >= 0 && activeIndex < count
          ? assistItems[activeIndex]
          : keyword
      runSearch(target)
    }
  }

  /** 热榜 / 建议面板，桌面与手机端共用内容，仅定位不同 */
  const assistPanel = (
    <div
      className={cn(
        'music-glass-text zen-dropdown-enter absolute z-[2001] px-3 pb-2 pt-[10px]',
        isMobile
          ? 'left-3 right-3 top-[54px] w-auto'
          : 'left-0 top-[34px] w-[260px]'
      )}
      style={{
        backgroundColor:
          'color-mix(in srgb, var(--md-sys-color-surface-container) 82%, transparent)',
        backdropFilter: 'blur(12px)',
        WebkitBackdropFilter: 'blur(12px)',
        border:
          '1px solid color-mix(in srgb, var(--md-sys-color-outline-variant) 70%, transparent)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.25)',
      }}
    >
      {/* 面板四角框线 */}
      {PANEL_CORNERS.map((pos) => (
        <span
          key={`panel-corner-${pos}`}
          aria-hidden="true"
          className={cn('pointer-events-none absolute h-[7px] w-[7px]', pos)}
          style={{ borderColor: 'var(--md-sys-color-on-surface)' }}
        />
      ))}
      {/* 标题、数量与分隔线 */}
      <div className="flex items-center gap-1">
        <span
          className="font-mono text-[11px] font-bold tracking-[1.2px]"
          style={{ color: 'var(--md-sys-color-on-surface)' }}
        >
          {assistMode === 'hot' ? 'HOT SEARCH' : 'SUGGESTIONS'}
        </span>
        {assistItems.length > 0 && (
          <span
            className="font-mono text-[11px] tracking-[1px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            [{assistItems.length}]
          </span>
        )}
        <div
          className="ml-1 h-px flex-1"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-on-surface) 70%, transparent)',
          }}
        />
      </div>
      {/* 条目区 */}
      <div ref={assistBodyRef} className="mt-1 max-h-[300px] overflow-y-auto">
        {assistLoading ? (
          <div
            className="py-2 font-mono text-[10px] tracking-[1px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            LOADING...
          </div>
        ) : assistItems.length === 0 ? (
          <div
            className="py-2 font-mono text-[10px] tracking-[1px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {assistMode === 'hot' ? 'NO HOT SEARCH' : 'NO SUGGESTION'}
          </div>
        ) : (
          assistItems.map((word, index) => {
            const active = index === activeIndex
            return (
              <button
                key={`${word}-${index}`}
                type="button"
                data-assist-index={index}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => runSearch(word)}
                className="grid w-full grid-cols-[34px_1fr] items-center bg-no-repeat text-left"
                style={{
                  minHeight: '32px',
                  backgroundImage:
                    'linear-gradient(90deg, color-mix(in srgb, var(--md-sys-color-on-surface) 92%, transparent) 0%, color-mix(in srgb, var(--md-sys-color-on-surface) 92%, transparent) 100%)',
                  backgroundSize: active ? '100% 100%' : '0% 100%',
                  transition:
                    'background-size .68s cubic-bezier(0.08, 0.88, 0.18, 1), color .28s ease',
                }}
              >
                <span
                  className="px-2 text-right font-mono text-[10px] tracking-[1px]"
                  style={{
                    color: active
                      ? 'var(--md-sys-color-surface)'
                      : 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  {String(index + 1).padStart(2, '0')}
                </span>
                <span
                  className="min-w-0 truncate pr-3 text-[13px] font-bold"
                  style={{
                    color: active
                      ? 'var(--md-sys-color-surface)'
                      : 'var(--md-sys-color-on-surface)',
                  }}
                >
                  {word}
                </span>
              </button>
            )
          })
        )}
      </div>
    </div>
  )

  return (
    <header className="relative flex shrink-0 items-center gap-4 px-6 pt-4 pb-2 md:px-8 max-md:gap-2 max-md:px-3 max-md:pt-3 max-md:pb-1.5">
      {/* 左：搜索框，默认隐藏，鼠标移入才显示 */}
      {!isMobile && (
        <div
          className="group relative h-10 w-56 shrink-0"
          onMouseEnter={() => setSearchVisible(true)}
          onMouseLeave={() => {
            // 仅未聚焦时收起，避免鼠标短暂划出打断输入
            if (
              !searchInputRef.current ||
              document.activeElement !== searchInputRef.current
            ) {
              setSearchVisible(false)
            }
          }}
        >
          <div
            className={cn(
              'music-glass-text glass absolute left-0 top-1/2 flex h-9 -translate-y-1/2 items-center overflow-hidden transition-[width,border-color,opacity] duration-300 ease-[cubic-bezier(0.24,0.97,0.59,1)]',
              focused ? 'w-[260px]' : 'w-[220px]',
              !searchVisible && 'pointer-events-none opacity-0'
            )}
            style={{
              borderRadius: 'calc(var(--md-sys-shape-corner) / 2)',
              borderColor: focused
                ? 'var(--md-sys-color-primary)'
                : 'var(--glass-border)',
            }}
          >
            <input
              ref={searchInputRef}
              value={keyword}
              onChange={(e) => {
                setKeyword(e.target.value)
                // 清空输入立即回退热榜
                if (!e.target.value.trim()) {
                  requestSeqRef.current++
                  if (focused) void loadHotList()
                }
              }}
              onKeyDown={handleSearchKeyDown}
              onFocus={handleSearchFocus}
              onBlur={handleSearchBlur}
              onCompositionStart={() => setIsComposing(true)}
              onCompositionEnd={() => setIsComposing(false)}
              placeholder={page === 'bilibili' ? 'SEARCH BILIBILI' : 'SEARCH'}
              aria-label={t('搜索音乐')}
              spellCheck={false}
              className="h-full w-full bg-transparent px-[10px] text-center text-[13px] font-bold outline-none placeholder:text-[11px] placeholder:font-normal placeholder:tracking-[2px]"
              style={{
                color: 'var(--md-sys-color-on-surface)',
                caretColor: 'var(--md-sys-color-on-surface)',
              }}
            />
          </div>

          {/* 热榜 / 建议面板，B站页不展示 */}
          {focused && page !== 'bilibili' && assistPanel}
        </div>
      )}

      {/* 手机端搜索图标 */}
      {isMobile && (
        <button
          type="button"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-opacity active:scale-90"
          style={{
            border:
              '1px solid color-mix(in srgb, var(--md-sys-color-on-surface) 40%, transparent)',
          }}
          onClick={() => setMobileSearchOpen(true)}
          aria-label={t('搜索音乐')}
          title={t('搜索音乐')}
        >
          <Search
            className="h-5 w-5"
            style={{ color: 'var(--md-sys-color-on-surface)' }}
          />
        </button>
      )}

      {/* 手机端全宽搜索层 */}
      {isMobile && mobileSearchOpen && (
        <div
          className="music-glass-text absolute inset-0 z-[2002] flex items-center gap-2 px-3 pb-2 pt-3"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-surface) 92%, transparent)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
          }}
        >
          <div
            className="glass flex h-9 min-w-0 flex-1 items-center overflow-hidden"
            style={{
              borderRadius: 'calc(var(--md-sys-shape-corner) / 2)',
              borderColor: focused
                ? 'var(--md-sys-color-primary)'
                : 'var(--glass-border)',
            }}
          >
            <input
              ref={searchInputRef}
              autoFocus
              value={keyword}
              onChange={(e) => {
                setKeyword(e.target.value)
                if (!e.target.value.trim()) {
                  requestSeqRef.current++
                  if (focused) void loadHotList()
                }
              }}
              onKeyDown={handleSearchKeyDown}
              onFocus={handleSearchFocus}
              onBlur={handleSearchBlur}
              onCompositionStart={() => setIsComposing(true)}
              onCompositionEnd={() => setIsComposing(false)}
              enterKeyHint="search"
              placeholder={
                page === 'bilibili' ? t('搜索B站视频') : t('搜索歌曲、歌手')
              }
              aria-label={t('搜索音乐')}
              spellCheck={false}
              className="h-full w-full bg-transparent px-3 text-left text-[14px] outline-none placeholder:font-normal"
              style={{
                color: 'var(--md-sys-color-on-surface)',
                caretColor: 'var(--md-sys-color-on-surface)',
              }}
            />
          </div>
          <button
            type="button"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-opacity active:scale-90"
            style={{
              backgroundColor:
                'color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent)',
            }}
            onClick={() => {
              setMobileSearchOpen(false)
              setFocused(false)
              setActiveIndex(-1)
            }}
            aria-label={t('关闭搜索')}
          >
            <X
              className="h-5 w-5"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            />
          </button>
          {focused && assistPanel}
        </div>
      )}

      {/* 中：导航链接组 */}
      <nav
        ref={navRef}
        className="relative flex min-w-0 flex-1 items-center justify-center gap-[clamp(18px,3vw,40px)] max-md:gap-3"
        aria-label={t('音乐页面导航')}
      >
        {/* 当前页下划线 */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0 z-[2]"
          style={{
            left: trackerLeft,
            width: TRACKER_WIDTH,
            height: 2,
            backgroundColor: 'var(--md-sys-color-on-surface)',
            opacity: trackerVisible ? 1 : 0,
            transition: 'left 0.3s ease, opacity 0.25s ease',
          }}
        />
        {navCollapsed ? (
          <>
            {/* 网易云音乐合并按钮 */}
            <div className="relative shrink-0">
              <button
                ref={ncmButtonRef}
                type="button"
                onClick={() => setNcmMenuOpen((v) => !v)}
                // 阻断外点关闭捕获层，保证按钮可正常开/关面板
                onPointerDown={(e) => e.stopPropagation()}
                className={cn(
                  'inline-flex items-center gap-1 md:text-xl shrink-0 font-medium transition-opacity hover:opacity-70 max-md:text-[14px]',
                  NCM_NAV_KEYS.has(page) ? 'opacity-100' : 'opacity-60'
                )}
                style={{
                  color: NCM_NAV_KEYS.has(page)
                    ? 'var(--md-sys-color-on-surface)'
                    : 'var(--md-sys-color-on-surface-variant)',
                }}
                aria-haspopup="menu"
                aria-expanded={ncmMenuOpen}
                aria-label={t('网易云音乐分区导航')}
              >
                {t('网易云音乐')}
                <ChevronDown
                  className={cn(
                    'h-4 w-4 transition-transform duration-200',
                    ncmMenuOpen && 'rotate-180'
                  )}
                  aria-hidden="true"
                />
              </button>

              {/* 分区选择面板 */}
              {ncmMenuOpen && (
                <div
                  className="music-glass-text zen-dropdown-enter glass-strong absolute left-1/2 top-[calc(100%+10px)] z-[2001] ml-[-5.5rem] w-44 rounded-[var(--md-sys-shape-corner)] p-1.5 [transform-origin:top_center]"
                  style={{
                    boxShadow:
                      '0 8px 24px -8px color-mix(in srgb, var(--md-sys-color-primary) 25%, transparent)',
                  }}
                  role="menu"
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  {PANEL_CORNERS.map((pos) => (
                    <span
                      key={`ncm-corner-${pos}`}
                      aria-hidden="true"
                      className={cn(
                        'pointer-events-none absolute h-[7px] w-[7px]',
                        pos
                      )}
                      style={{
                        borderColor: 'var(--md-sys-color-on-surface)',
                      }}
                    />
                  ))}
                  {NCM_NAV_ITEMS.map((item, idx) => {
                    const active = page === item.key
                    return (
                      <button
                        key={item.key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        onClick={() => {
                          setPage(item.key)
                          setNcmMenuOpen(false)
                        }}
                        className="zen-dropdown-item flex w-full items-center gap-2.5 rounded-[var(--md-sys-shape-corner)] px-2.5 py-2 text-left text-sm transition-all hover:bg-[var(--md-sys-color-surface-container-highest)] hover:translate-x-0.5"
                        style={
                          {
                            '--item-delay': `${idx * ITEM_DELAY_STEP}ms`,
                            color: active
                              ? 'var(--md-sys-color-on-surface)'
                              : 'color-mix(in srgb, var(--md-sys-color-on-surface) 62%, transparent)',
                          } as React.CSSProperties
                        }
                      >
                        {/* 当前分区方块指示 */}
                        <span
                          className={cn(MODE_MARKER, 'shrink-0')}
                          style={{
                            backgroundColor: active
                              ? 'var(--md-sys-color-on-surface)'
                              : 'transparent',
                          }}
                          aria-hidden="true"
                        />
                        <span className="flex-1 truncate">{t(item.label)}</span>
                      </button>
                    )
                  })}
                  <div
                    className="mx-1 my-1.5 h-px"
                    style={{
                      backgroundColor:
                        'color-mix(in srgb, var(--md-sys-color-outline) 40%, transparent)',
                    }}
                  />
                  {/* 展开完整导航 */}
                  <button
                    type="button"
                    onClick={() => {
                      setMusicSettings({ musicNavCollapsed: false })
                      setNcmMenuOpen(false)
                    }}
                    className="zen-dropdown-item flex w-full items-center gap-2.5 rounded-[var(--md-sys-shape-corner)] px-2.5 py-2 text-left text-sm text-[var(--md-sys-color-on-surface)] transition-all hover:bg-[var(--md-sys-color-surface-container-highest)] hover:translate-x-0.5"
                    style={
                      {
                        '--item-delay': `${NCM_NAV_ITEMS.length * ITEM_DELAY_STEP}ms`,
                      } as React.CSSProperties
                    }
                  >
                    <UnfoldVertical className="h-4 w-4 text-[var(--md-sys-color-on-surface-variant)]" />
                    {t('展开完整导航')}
                  </button>
                </div>
              )}
            </div>

            {/* 哔哩哔哩直达按钮 */}
            <button
              ref={biliButtonRef}
              type="button"
              onClick={() => setPage('bilibili')}
              className={cn(
                'md:text-xl shrink-0 font-medium transition-opacity hover:opacity-70 max-md:text-[14px]',
                page === 'bilibili' ? 'opacity-100' : 'opacity-60'
              )}
              style={{
                color:
                  page === 'bilibili'
                    ? 'var(--md-sys-color-on-surface)'
                    : 'var(--md-sys-color-on-surface-variant)',
              }}
              aria-current={page === 'bilibili' ? 'page' : undefined}
            >
              {t('哔哩哔哩')}
            </button>
          </>
        ) : (
          <>
            {NAV_ITEMS.map((item) => {
              const active = page === item.key
              return (
                <button
                  key={item.key}
                  ref={(el) => {
                    navItemRefs.current[item.key] = el
                  }}
                  type="button"
                  onClick={() => setPage(item.key)}
                  className={cn(
                    'md:text-xl shrink-0 font-medium transition-opacity hover:opacity-70 max-md:text-[14px]',
                    active ? 'opacity-100' : 'opacity-60'
                  )}
                  style={{
                    color: active
                      ? 'var(--md-sys-color-on-surface)'
                      : 'var(--md-sys-color-on-surface-variant)',
                  }}
                  aria-current={active ? 'page' : undefined}
                >
                  {t(item.label)}
                </button>
              )
            })}
            {/* 折叠导航 */}
            <button
              type="button"
              onClick={() => setMusicSettings({ musicNavCollapsed: true })}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full opacity-50 transition-opacity hover:opacity-100 active:scale-90"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
              title={t('折叠导航：网易云分区合并为「网易云音乐」按钮')}
              aria-label={t('折叠导航')}
            >
              <FoldVertical className="h-4 w-4" />
            </button>
          </>
        )}
      </nav>

      {/* 右：账户菜单 */}
      <div className="relative flex w-56 shrink-0 items-center justify-end max-md:w-9">
        <button
          type="button"
          className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-full transition-opacity hover:opacity-80"
          style={{
            border:
              '1px solid color-mix(in srgb, var(--md-sys-color-on-surface) 40%, transparent)',
          }}
          onClick={() => setMenuOpen((prev) => !prev)}
          aria-label={loginStatus.loggedIn ? t('账号菜单') : t('账号登录')}
          title={loginStatus.loggedIn ? t('账号菜单') : t('账号登录')}
        >
          {loginStatus.loggedIn && loginStatus.avatarUrl ? (
            <img
              src={neteaseImageUrl(loginStatus.avatarUrl, 80)}
              onError={fallbackNcmAvatar}
              alt={loginStatus.nickname ?? t('网易云账号')}
              className="h-full w-full object-cover"
            />
          ) : (
            <User
              className="h-5 w-5 translate-y-[1px]"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            />
          )}
        </button>

        {/* 账户菜单：账号信息、房间模式、设置、登录 */}
        {menuOpen && (
          <div
            className="music-glass-text zen-dropdown-enter glass-strong absolute right-0 top-11 z-[2001] w-52 rounded-[var(--md-sys-shape-corner)] p-1.5"
            style={{
              boxShadow:
                '0 8px 24px -8px color-mix(in srgb, var(--md-sys-color-primary) 25%, transparent)',
            }}
            role="menu"
            onPointerDown={(e) => e.stopPropagation()}
          >
            {/* 账号信息头部 */}
            <div
              className="zen-dropdown-item flex items-center gap-2 rounded-[var(--md-sys-shape-corner)] px-2.5 py-2"
              style={
                {
                  backgroundColor: 'var(--glass-bg)',
                  '--item-delay': '0ms',
                } as React.CSSProperties
              }
              title={loginStatus.nickname ?? t('未登录')}
            >
              {loginStatus.loggedIn && loginStatus.avatarUrl ? (
                <img
                  src={neteaseImageUrl(loginStatus.avatarUrl, 80)}
                  onError={fallbackNcmAvatar}
                  alt={loginStatus.nickname ?? t('网易云账号')}
                  className="h-8 w-8 shrink-0 rounded-full object-cover"
                />
              ) : (
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
                  style={{
                    backgroundColor:
                      'color-mix(in srgb, var(--md-sys-color-on-surface) 12%, transparent)',
                  }}
                >
                  <User
                    className="h-4 w-4"
                    style={{ color: 'var(--md-sys-color-on-surface)' }}
                  />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <p
                  className="truncate text-sm font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface)' }}
                >
                  {loginStatus.loggedIn
                    ? (loginStatus.nickname ?? t('已登录'))
                    : t('未登录')}
                </p>
                <p
                  className="text-xs"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  {loginStatus.loggedIn
                    ? ncmVipLabel(loginStatus.vipType, loginStatus.vipStatus)
                      ? t('网易云账号 · {{value}}', {
                          value: ncmVipLabel(
                            loginStatus.vipType,
                            loginStatus.vipStatus
                          ),
                        })
                      : t('网易云账号')
                    : t('尚未登录网易云')}
                </p>
              </div>
            </div>

            <div
              className="mx-1 my-1.5 h-px"
              style={{
                backgroundColor:
                  'color-mix(in srgb, var(--md-sys-color-outline) 40%, transparent)',
              }}
            />

            {/* 房间模式分组 */}
            {roomModeMenu && (
              <>
                <div
                  className="zen-dropdown-item px-2.5 pb-1 text-[10px] font-medium tracking-wide"
                  style={
                    {
                      '--item-delay': `${ITEM_DELAY_STEP}ms`,
                      color:
                        'color-mix(in srgb, var(--md-sys-color-on-surface) 60%, transparent)',
                    } as React.CSSProperties
                  }
                >
                  {t('房间模式')}
                </div>
                {(roomModeMenu.isHost ? MODE_ORDER : [roomMode]).map(
                  (m, idx) => {
                    const active = m === roomMode
                    const interactive = roomModeMenu.isHost
                    return interactive ? (
                      <button
                        key={m}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        disabled={roomModeMenu.isSwitching}
                        onClick={() => handleMenuModeSwitch(m)}
                        className={cn(
                          'zen-dropdown-item flex w-full items-center gap-2.5 rounded-[var(--md-sys-shape-corner)] px-2.5 py-2 text-left text-sm transition-all hover:bg-[var(--md-sys-color-surface-container-highest)] hover:translate-x-0.5',
                          roomModeMenu.isSwitching &&
                            'cursor-not-allowed opacity-60'
                        )}
                        style={
                          {
                            '--item-delay': `${(idx + 2) * ITEM_DELAY_STEP}ms`,
                            color: active
                              ? 'var(--md-sys-color-on-surface)'
                              : 'color-mix(in srgb, var(--md-sys-color-on-surface) 62%, transparent)',
                          } as React.CSSProperties
                        }
                      >
                        {/* 当前模式方块指示 */}
                        <span
                          className={cn(MODE_MARKER, 'shrink-0')}
                          style={{
                            backgroundColor: active
                              ? 'var(--md-sys-color-on-surface)'
                              : 'transparent',
                          }}
                          aria-hidden="true"
                        />
                        <span className="flex-1 truncate">
                          {t(MODE_LABELS[m])}
                        </span>
                      </button>
                    ) : (
                      <div
                        key={m}
                        className="zen-dropdown-item flex items-center gap-2.5 rounded-[var(--md-sys-shape-corner)] px-2.5 py-2 text-sm"
                        style={
                          {
                            '--item-delay': `${(idx + 2) * ITEM_DELAY_STEP}ms`,
                            color:
                              'color-mix(in srgb, var(--md-sys-color-on-surface) 80%, transparent)',
                          } as React.CSSProperties
                        }
                        title={t('由房主控制模式切换')}
                      >
                        <span
                          className={cn(MODE_MARKER, 'shrink-0')}
                          style={{
                            backgroundColor: 'var(--md-sys-color-on-surface)',
                          }}
                          aria-hidden="true"
                        />
                        <span className="flex-1 truncate">
                          {t(MODE_LABELS[m])}
                        </span>
                      </div>
                    )
                  }
                )}
                <div
                  className="mx-1 my-1.5 h-px"
                  style={{
                    backgroundColor:
                      'color-mix(in srgb, var(--md-sys-color-outline) 40%, transparent)',
                  }}
                />
              </>
            )}

            {/* 设置 */}
            <button
              type="button"
              className="zen-dropdown-item flex w-full items-center gap-2.5 rounded-[var(--md-sys-shape-corner)] px-2.5 py-2 text-left text-sm text-[var(--md-sys-color-on-surface)] transition-all hover:bg-[var(--md-sys-color-surface-container-highest)] hover:translate-x-0.5"
              style={
                {
                  '--item-delay': `${(roomModeMenu ? MODE_ORDER.length + 2 : 2) * ITEM_DELAY_STEP}ms`,
                } as React.CSSProperties
              }
              onClick={() => {
                setMenuOpen(false)
                setPage('settings')
              }}
            >
              <Settings className="h-4 w-4 text-[var(--md-sys-color-on-surface-variant)]" />
              {t('设置')}
            </button>
            {/* 退出登录 / 账号登录 */}
            {loginStatus.loggedIn ? (
              <button
                type="button"
                className="zen-dropdown-item flex w-full items-center gap-2.5 rounded-[var(--md-sys-shape-corner)] px-2.5 py-2 text-left text-sm text-[var(--md-sys-color-error)] transition-all hover:bg-[var(--md-sys-color-error-container)] hover:translate-x-0.5"
                style={
                  {
                    '--item-delay': `${(roomModeMenu ? MODE_ORDER.length + 3 : 3) * ITEM_DELAY_STEP}ms`,
                  } as React.CSSProperties
                }
                onClick={() => {
                  setMenuOpen(false)
                  // 删除后端凭证并清空本地登录态
                  void apiPost('/api/music/logout').catch(() => {
                    // 网络失败也清空本地态
                  })
                  useMusicStore.getState().setLoginStatus({ loggedIn: false })
                }}
              >
                <LogOut className="h-4 w-4" />
                {t('退出登录')}
              </button>
            ) : (
              <button
                type="button"
                className="zen-dropdown-item flex w-full items-center gap-2.5 rounded-[var(--md-sys-shape-corner)] px-2.5 py-2 text-left text-sm text-[var(--md-sys-color-primary)] transition-all hover:bg-[var(--md-sys-color-primary-container)] hover:translate-x-0.5"
                style={
                  {
                    '--item-delay': `${(roomModeMenu ? MODE_ORDER.length + 3 : 3) * ITEM_DELAY_STEP}ms`,
                  } as React.CSSProperties
                }
                onClick={() => {
                  setMenuOpen(false)
                  setLoginModalOpen(true)
                }}
              >
                <LogIn className="h-4 w-4" />
                {t('账号登录')}
              </button>
            )}
            {/* 房主登录提示 */}
            {isHost && !loginStatus.loggedIn && (
              <div
                className="zen-dropdown-item px-2.5 pb-1 pt-1.5 text-[10px] leading-snug"
                style={
                  {
                    '--item-delay': `${(roomModeMenu ? MODE_ORDER.length + 4 : 4) * ITEM_DELAY_STEP}ms`,
                    color:
                      'color-mix(in srgb, var(--md-sys-color-on-surface) 55%, transparent)',
                  } as React.CSSProperties
                }
              >
                {t('登录网易云后全房间可播 VIP')}
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  )
}
