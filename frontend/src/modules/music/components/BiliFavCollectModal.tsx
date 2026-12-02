/** B站 收藏夹选择弹窗；列表走 60s 模块缓存，封面经后端代理规避 CDN 403 */
import { useEffect, useRef, useState } from 'react'
import { ListMusic, Loader2, X } from 'lucide-react'
import { apiPost } from '../musicApi'
import { message } from '@/components/ui/message'
import { LoadingLine } from '@/components/ui/LoadingLine'
import { cn } from '@/lib/utils'
import { CloudModal, type CloudModalHandle } from './CloudModal'
import {
  prefetchBiliFavFolders,
  type BilibiliFavFolder,
} from '@/modules/bilibili/bilibiliApi'
import {
  buildBilibiliImageProxyUrl,
  isBilibiliImageUrl,
} from '@/modules/movie-source/resolveSource'
import { t } from '@/i18n'

interface BiliFavCollectModalProps {
  open: boolean
  bvid: string
  // folderTitle 为实际收藏到的收藏夹名
  onCollected?: (bvid: string, folderTitle?: string) => void
  onClose: () => void
}

export function BiliFavCollectModal({
  open,
  bvid,
  onCollected,
  onClose,
}: BiliFavCollectModalProps) {
  const [folders, setFolders] = useState<BilibiliFavFolder[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [collectingId, setCollectingId] = useState<number | null>(null)
  const modalRef = useRef<CloudModalHandle>(null)

  // 打开即请求收藏夹；setTimeout(0) 避免在 effect 内同步 setState
  useEffect(() => {
    if (!open) return
    let cancelled = false
    const fetchPromise = prefetchBiliFavFolders()
    const timer = setTimeout(() => {
      if (cancelled) return
      setLoading(true)
      setError(null)
      void (async () => {
        try {
          const list = await fetchPromise
          if (!cancelled) setFolders(list)
        } catch (err) {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : t('获取收藏夹失败'))
          }
        } finally {
          if (!cancelled) setLoading(false)
        }
      })()
    }, 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open])

  const handleCollect = async (folder: BilibiliFavFolder) => {
    if (collectingId != null) return
    setCollectingId(folder.id)
    try {
      const { data, ok } = await apiPost<{
        success?: boolean
        message?: string
        folderTitle?: string
      }>('/api/stream/bilibili/fav/collect', { bvid, mediaId: folder.id })
      if (!ok || data?.success === false) {
        throw new Error(data?.message || t('收藏失败'))
      }
      message.success(
        t('已收藏到「{{value}}」', { value: data?.folderTitle || folder.title })
      )
      onCollected?.(bvid, data?.folderTitle || folder.title)
      modalRef.current?.requestClose()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t('收藏失败'))
    } finally {
      setCollectingId(null)
    }
  }

  if (!open) return null

  return (
    /* portal 到 body：祖先的 transform 会让 position:fixed 相对祖先定位 */
    <CloudModal
      ref={modalRef}
      open={open}
      portal
      width="min(360px, calc(100vw - 32px))"
      height="min(420px, calc(100vh - 160px))"
      onClose={onClose}
    >
      {(unfoldDone) => (
        <>
          {unfoldDone && (
            <>
              
              <div
                className="relative shrink-0 border-b border-white/70 px-5 pb-3 pt-4"
                style={{ animation: 'cloud-add-title-in 0.2s 0.25s both' }}
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -left-1 top-2 select-none text-[56px] font-black leading-none tracking-tight text-[rgba(255,255,255,0.08)]"
                >
                  FAV
                </span>
                <p className="relative text-center text-[15px] font-bold text-white">
                  {t('添加到哔哩哔哩收藏夹')}
                </p>
              </div>
              <div className="zen-scroll relative min-h-0 flex-1 overflow-y-auto px-3 py-3">
                {loading && (
                  <LoadingLine
                    text={t('正在获取收藏夹…')}
                    className="h-auto py-6 font-bold text-white/60"
                  />
                )}
                {!loading && error && (
                  <p className="py-4 text-center text-xs font-bold text-white/60">
                    {error}
                  </p>
                )}
                {!loading && !error && folders.length === 0 && (
                  <p className="py-4 text-center text-xs font-bold text-white/60">
                    {t('暂无收藏夹')}
                  </p>
                )}
                {!loading &&
                  !error &&
                  folders.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => void handleCollect(f)}
                      disabled={collectingId != null}
                      className="group flex w-full items-center gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-[rgba(255,255,255,0.08)] disabled:opacity-60"
                    >
                      <span
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md overflow-hidden"
                        style={{ backgroundColor: 'rgba(255, 255, 255, 0.1)' }}
                      >
                        {f.cover ? (
                          <img
                            loading="lazy"
                            decoding="async"
                            src={
                              isBilibiliImageUrl(f.cover)
                                ? buildBilibiliImageProxyUrl(f.cover)
                                : f.cover
                            }
                            alt=""
                            className="h-full w-full object-cover"
                            onError={(e) => {
                              e.currentTarget.style.display = 'none'
                            }}
                          />
                        ) : (
                          <ListMusic className="h-4 w-4 text-white/50" />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-bold text-white">
                          {f.title}
                        </span>
                        <span className="block text-[11px] font-medium text-white/50">
                          {t('{{mediaCount}} 个视频', {
                            mediaCount: f.mediaCount,
                          })}
                        </span>
                      </span>
                      {collectingId === f.id && (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-white/70" />
                      )}
                    </button>
                  ))}
              </div>
            </>
          )}
          
          <button
            type="button"
            onClick={() => modalRef.current?.requestClose()}
            className="absolute right-3 top-3 z-[3] flex h-6 w-6 items-center justify-center rounded-full transition-opacity hover:opacity-70"
            style={{ backgroundColor: 'rgba(255, 255, 255, 0.12)' }}
            title={t('关闭')}
            aria-label={t('关闭')}
          >
            <X className={cn('h-3.5 w-3.5 text-white')} />
          </button>
        </>
      )}
    </CloudModal>
  )
}
