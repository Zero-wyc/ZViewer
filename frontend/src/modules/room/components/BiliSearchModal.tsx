/**
 * B站 视频搜索弹窗：复用音乐模块后端搜索，选中后回填 BV 链接
 * 标题剥离 <em> 高亮标记；封面走图片代理（hdslb 防盗链）
 * 结果瀑布流布局，分页加载更多
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, Loader2, Search, SearchX, Tv } from 'lucide-react'
import { FullscreenOverlay } from '@/components/ui/FullscreenOverlay'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Text, Paragraph } from '@/components/ui/Typography'
import { message } from '@/components/ui/message'
import {
  searchBilibiliVideos,
  getBilibiliVideoView,
  type BilibiliVideoItem,
  type BilibiliVideoViewInfo,
} from '@/modules/bilibili/bilibiliApi'
import { buildBilibiliImageProxyUrl } from '@/modules/movie-source/resolveSource'
import { formatDuration } from '@/lib/utils'
import { formatCountShort } from '@/lib/format'
import { t } from '@/i18n'

interface BiliSearchModalProps {
  open: boolean
  onClose: () => void
  /** 选中某条结果（参数为该视频的 B站 链接，回填到添加面板） */
  onSelect: (url: string) => void
}

/** 剥离 B站 搜索标题里的 <em class="keyword"> 高亮标记 */
function stripEm(title: string): string {
  return title.replace(/<\/?em[^>]*>/g, '')
}

export function BiliSearchModal({
  open,
  onClose,
  onSelect,
}: BiliSearchModalProps) {
  const [keyword, setKeyword] = useState('')
  const [items, setItems] = useState<BilibiliVideoItem[]>([])
  const [total, setTotal] = useState<number | null>(null)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [searched, setSearched] = useState(false)
  /** 防止快速切页时旧响应覆盖新结果 */
  const requestSeqRef = useRef(0)

  // 多 P 进入二级选择页，单 P 直接回填链接
  const [detailItem, setDetailItem] = useState<BilibiliVideoItem | null>(null)
  const [detailTitle, setDetailTitle] = useState('')
  const [detailPages, setDetailPages] = useState<
    BilibiliVideoViewInfo['pages']
  >([])
  const [detailLoading, setDetailLoading] = useState(false)

  useEffect(() => {
    if (!open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 关闭时清理二级页
      setDetailItem(null)
    }
  }, [open])

  const handleCardClick = useCallback(
    async (v: BilibiliVideoItem) => {
      setDetailItem(v)
      setDetailTitle(stripEm(v.title))
      setDetailPages([])
      setDetailLoading(true)
      try {
        const info = await getBilibiliVideoView(v.bvid)
        if (info.pages.length > 1) {
          setDetailTitle(stripEm(info.title) || stripEm(v.title))
          setDetailPages(info.pages)
        } else {
          // 单 P：直接选中根链接
          onSelect(`https://www.bilibili.com/video/${v.bvid}`)
          onClose()
          setDetailItem(null)
        }
      } catch (err) {
        // 拉取失败则回退为选中根链接
        console.error('[BiliSearchModal] load video pages error:', err)
        message.warning(
          err instanceof Error
            ? t('{{message}}，已按单 P 添加', { message: err.message })
            : t('获取分 P 失败，已按单 P 添加')
        )
        onSelect(`https://www.bilibili.com/video/${v.bvid}`)
        onClose()
        setDetailItem(null)
      } finally {
        setDetailLoading(false)
      }
    },
    [onSelect, onClose]
  )

  const doSearch = useCallback(
    async (kw: string, targetPage: number, append: boolean) => {
      const trimmed = kw.trim()
      if (!trimmed) {
        message.warning(t('请输入搜索关键词'))
        return
      }
      const seq = ++requestSeqRef.current
      if (append) {
        setLoadingMore(true)
      } else {
        setLoading(true)
      }
      try {
        const { items: newItems, total: newTotal } = await searchBilibiliVideos(
          trimmed,
          targetPage
        )
        if (seq !== requestSeqRef.current) return
        setItems((prev) => (append ? [...prev, ...newItems] : newItems))
        setTotal(newTotal)
        setPage(targetPage)
        setSearched(true)
      } catch (err) {
        if (seq !== requestSeqRef.current) return
        message.error(err instanceof Error ? err.message : t('搜索失败'))
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false)
          setLoadingMore(false)
        }
      }
    },
    []
  )

  // 重新打开保留上次结果与关键词，便于微调重搜

  const hasMore =
    searched && items.length > 0 && (total == null || items.length < total)

  return (
    <FullscreenOverlay
      open={open}
      onClose={onClose}
      className="max-w-4xl h-[624px]"
      title={t('搜索 B站 视频')}
    >
      <div className="flex h-full flex-col">
        {/* 搜索区 */}
        <div className="mb-4 flex gap-3">
          <Input
            size="md"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void doSearch(keyword, 1, false)
              }
            }}
            placeholder={t('输入关键词搜索 B站 视频')}
            className="flex-1"
          />
          <Button
            variant="primary"
            size="md"
            icon={<Search className="h-4 w-4" />}
            loading={loading}
            onClick={() => void doSearch(keyword, 1, false)}
            className="h-[42px] shrink-0"
          >
            {t('搜索')}
          </Button>
        </div>

        {detailItem ? (
          /* 分 P 选择页 */
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="mb-3 flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                icon={<ArrowLeft className="h-4 w-4" />}
                onClick={() => setDetailItem(null)}
              >
                {t('返回')}
              </Button>
              <Text
                className="truncate text-sm font-semibold"
                title={detailTitle}
              >
                {detailTitle}
              </Text>
            </div>
            <div className="zen-scroll min-h-0 flex-1 overflow-y-auto pr-0.5">
              {detailLoading ? (
                <div className="flex h-32 items-center justify-center">
                  <Loader2
                    className="h-5 w-5 animate-spin"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  />
                </div>
              ) : (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-2">
                  {detailPages.map((p) => (
                    <button
                      key={p.page}
                      type="button"
                      onClick={() => {
                        onSelect(
                          `https://www.bilibili.com/video/${detailItem.bvid}?p=${p.page}`
                        )
                        onClose()
                      }}
                      className="flex min-w-0 items-center gap-2 rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline-variant)] px-3 py-2.5 text-left transition-all hover:-translate-y-0.5 hover:border-[var(--md-sys-color-primary)] hover:shadow-sm"
                    >
                      <span
                        className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold leading-none"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-primary-container)',
                          color: 'var(--md-sys-color-on-primary-container)',
                        }}
                      >
                        P{p.page}
                      </span>
                      <Text
                        className="min-w-0 flex-1 truncate text-xs"
                        title={p.part}
                      >
                        {p.part || `P${p.page}`}
                      </Text>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* 工具栏 */}
            <div className="mb-3 flex items-center justify-between">
              <Text type="secondary" className="text-xs">
                {items.length > 0
                  ? t('共 {{value}} 条结果', { value: total ?? items.length })
                  : loading
                    ? t('搜索中...')
                    : t('输入关键词开始搜索')}
              </Text>
            </div>

            {/* 结果区瀑布流：multi-column 分列，
            卡片不跨列截断 */}
            <div className="zen-scroll min-h-0 flex-1 overflow-y-auto pr-0.5">
              {/* 列宽 180px 自适应列数：默认宽度下排 4 列，
              更宽视口自动增加列数，
              不固定列数以免拉大卡片 */}
              <div className="[columns:auto_180px] gap-3">
                {items.map((v) => (
                  <button
                    key={v.bvid}
                    type="button"
                    onClick={() => void handleCardClick(v)}
                    className="group mb-3 block w-full break-inside-avoid overflow-hidden rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline-variant)] text-left transition-all hover:-translate-y-0.5 hover:border-[var(--md-sys-color-primary)] hover:shadow-sm"
                  >
                    {/* 封面与时长角标 */}
                    <div className="relative aspect-video w-full overflow-hidden bg-[var(--glass-bg)]">
                      <img
                        src={buildBilibiliImageProxyUrl(v.pic)}
                        alt=""
                        loading="lazy"
                        className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        onError={(e) => {
                          ;(e.target as HTMLImageElement).style.visibility =
                            'hidden'
                        }}
                      />
                      <span
                        className="absolute bottom-1.5 right-1.5 rounded-md px-1.5 py-0.5 text-[10px] font-medium leading-none text-white"
                        style={{
                          backgroundColor: 'rgba(0, 0, 0, 0.65)',
                          textShadow: '0 1px 2px rgba(0, 0, 0, 0.8)',
                        }}
                      >
                        {formatDuration(v.duration)}
                      </span>
                    </div>
                    {/* 标题 + 元信息 */}
                    <div className="flex flex-col gap-1 p-2.5">
                      <Text
                        className="line-clamp-2 break-all text-xs font-medium leading-snug"
                        title={stripEm(v.title)}
                      >
                        {stripEm(v.title)}
                      </Text>
                      <Text
                        type="secondary"
                        className="truncate text-[10px] leading-tight"
                        title={v.upName}
                      >
                        {v.upName}
                      </Text>
                      <div
                        className="flex items-center gap-2 text-[10px] leading-tight"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {v.view != null && (
                          <span>
                            {t('{{value}}播放', {
                              value: formatCountShort(v.view),
                            })}
                          </span>
                        )}
                        {v.danmaku != null && (
                          <span>
                            {t('{{value}}弹幕', {
                              value: formatCountShort(v.danmaku),
                            })}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                ))}

                {/* 加载中与空态 */}
                {loading && items.length === 0 && (
                  <div className="flex [column-span:all] flex-col items-center justify-center gap-3 py-16">
                    <div
                      className="flex h-14 w-14 items-center justify-center rounded-full"
                      style={{ backgroundColor: 'var(--glass-bg)' }}
                    >
                      <Loader2
                        className="h-6 w-6 animate-spin"
                        style={{ color: 'var(--md-sys-color-primary)' }}
                      />
                    </div>
                    <Paragraph type="secondary" className="m-0 text-xs">
                      {t('正在搜索…')}
                    </Paragraph>
                  </div>
                )}

                {searched && !loading && items.length === 0 && (
                  <div className="flex [column-span:all] flex-col items-center justify-center gap-3 py-16">
                    <div
                      className="flex h-14 w-14 items-center justify-center rounded-full"
                      style={{ backgroundColor: 'var(--glass-bg)' }}
                    >
                      <SearchX
                        className="h-6 w-6"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      />
                    </div>
                    <Paragraph type="secondary" className="m-0 text-xs">
                      {t('没有找到相关视频')}
                    </Paragraph>
                  </div>
                )}

                {/* 首次打开空态 */}
                {!searched && !loading && items.length === 0 && (
                  <div className="flex [column-span:all] flex-col items-center justify-center gap-3 py-16">
                    <div
                      className="flex h-14 w-14 items-center justify-center rounded-full"
                      style={{ backgroundColor: 'var(--glass-bg)' }}
                    >
                      <Tv
                        className="h-6 w-6"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      />
                    </div>
                    <Paragraph type="secondary" className="m-0 text-xs">
                      {t('输入关键词开始搜索')}
                    </Paragraph>
                  </div>
                )}

                {hasMore && (
                  <Button
                    variant="secondary"
                    size="sm"
                    block
                    loading={loadingMore}
                    onClick={() => void doSearch(keyword, page + 1, true)}
                    className="mb-3 [column-span:all]"
                  >
                    {t('加载更多')}
                  </Button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </FullscreenOverlay>
  )
}
