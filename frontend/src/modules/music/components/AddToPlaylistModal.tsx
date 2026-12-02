import { neteaseImageUrl, fallbackNcmAvatar } from '../utils/neteaseImage'
/** 「添加到我的歌单」弹窗；歌单列表走模块缓存，加入走 /playlist/tracks op=add */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Loader2, Plus } from 'lucide-react'
import { apiPost } from '../musicApi'
import { message } from '@/components/ui/message'
import { LoadingLine } from '@/components/ui/LoadingLine'
import { CloudModal, type CloudModalHandle } from './CloudModal'
import {
  prefetchUserPlaylists,
  invalidateUserPlaylistCache,
  type UserPlaylistItem,
} from '../userPlaylists'
import { t } from '@/i18n'

interface AddToPlaylistModalProps {
  open: boolean
  song: { songId: number; name: string } | null
  onClose: () => void
}

type LoadState = 'idle' | 'loading' | 'ready' | 'error'

export function AddToPlaylistModal({
  open,
  song,
  onClose,
}: AddToPlaylistModalProps) {
  const [playlists, setPlaylists] = useState<UserPlaylistItem[]>([])
  const [loadState, setLoadState] = useState<LoadState>('idle')
  const [addingId, setAddingId] = useState<number | null>(null)
  const [createActive, setCreateActive] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [privacy, setPrivacy] = useState(false)
  const [creating, setCreating] = useState(false)

  // 遮罩、进出动画与 Esc 由 CloudModal 承载
  const modalRef = useRef<CloudModalHandle>(null)

  // 歌单列表走模块级缓存，触发按钮 hover 时已预取
  useEffect(() => {
    if (!open) return
    let cancelled = false
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 弹窗打开驱动的外部数据请求
    setLoadState('loading')
    void (async () => {
      try {
        const list = await prefetchUserPlaylists()
        if (cancelled) return
        setPlaylists(list)
        setLoadState('ready')
      } catch (err) {
        console.error('[AddToPlaylistModal] 歌单获取失败:', err)
        if (!cancelled) setLoadState('error')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (open) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 弹窗关闭复位内部态
    setCreateActive(false)
    setNewTitle('')
    setPrivacy(false)
    setAddingId(null)
    setCreating(false)
  }, [open])

  /** 「我喜欢的音乐」统一显示该名称 */
  const getPlaylistDisplayName = useCallback(
    (item: UserPlaylistItem): string =>
      item.specialType === 5 || item.name.includes('喜欢的音乐')
        ? t('我喜欢的音乐')
        : item.name,
    []
  )

  /** POST /playlist/tracks op=add */
  const addToPlaylist = useCallback(
    async (pid: number, displayName: string) => {
      if (!song || addingId != null) return
      setAddingId(pid)
      try {
        const { data } = await apiPost<{
          code?: number
          body?: { code?: number }
        }>(`/api/music/ncm/playlist/tracks?timestamp=${Date.now()}`, {
          op: 'add',
          pid,
          tracks: String(song.songId),
        })
        const code = data?.code ?? data?.body?.code
        if (code === 200 || code === 502) {
          // 502 = 已存在于歌单，视为成功
          message.success(
            code === 502
              ? t('已在{{displayName}}中', { displayName })
              : t('已添加到{{displayName}}', { displayName })
          )
          modalRef.current?.requestClose()
        } else {
          message.error(t('添加至歌单错误'))
        }
      } catch (err) {
        console.error('[AddToPlaylistModal] 添加到歌单失败:', err)
        message.error(t('添加至歌单错误'))
      } finally {
        setAddingId(null)
      }
    },
    [song, addingId]
  )

  /** POST /playlist/create 后向新歌单加入歌曲 */
  const createAndAdd = useCallback(async () => {
    const title = newTitle.trim()
    if (!title || !song || creating) return
    setCreating(true)
    try {
      const { data } = await apiPost<{ id?: number; code?: number }>(
        `/api/music/ncm/playlist/create?timestamp=${Date.now()}`,
        privacy ? { name: title, privacy: 10 } : { name: title }
      )
      const newId = data?.id
      if (!newId) {
        message.error(t('创建歌单失败'))
        return
      }
      message.success(t('已创建歌单「{{title}}」', { title }))
      invalidateUserPlaylistCache()
      setCreateActive(false)
      setNewTitle('')
      setPrivacy(false)
      await addToPlaylist(newId, title)
    } catch (err) {
      console.error('[AddToPlaylistModal] 创建歌单失败:', err)
      message.error(t('创建歌单失败'))
    } finally {
      setCreating(false)
    }
  }, [newTitle, privacy, song, creating, addToPlaylist])

  if (!open || !song) return null

  return (
    /* portal 到 body：祖先的 backdrop-filter 会成为 Backdrop Root，面板模糊无法采样页面背景 */
    <CloudModal
      ref={modalRef}
      open={open}
      portal
      anchor="bottom"
      variant="glass"
      corners="flash"
      zIndex={90}
      unfoldDuration={0.6}
      unfoldDelay={0.3}
      width="300px"
      height="min(500px, calc(100vh - 160px))"
      onClose={onClose}
    >
      {(unfoldDone) => (
        <div className="absolute inset-0 flex flex-col overflow-hidden">
          
          <div
            className="pointer-events-none absolute left-5 top-9 select-none text-[64px] font-bold leading-none"
            style={{
              color:
                'color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent)',
              animation: 'cloud-add-watermark-in 0.3s 0.6s both',
            }}
            aria-hidden="true"
          >
            ADD
          </div>

          
          <div
            className="relative z-[1] mt-7 shrink-0 text-center text-[15px] font-bold"
            style={{
              color: 'var(--md-sys-color-on-surface)',
              animation: 'cloud-add-title-in 0.3s 0.5s both',
            }}
          >
            {t('添加到我的歌单')}
          </div>

          
          <div
            className="relative z-[1] mt-4 min-h-0 flex-1 overflow-y-auto px-6 pb-6 [&::-webkit-scrollbar]:hidden"
            style={{ scrollbarWidth: 'none' }}
          >
            {/* 列表延后到展开动画结束挂载，避免动画期间批量渲染掉帧 */}
            {unfoldDone && loadState === 'loading' && (
              <LoadingLine
                text={t('正在获取歌单…')}
                spinnerClassName="h-3.5 w-3.5"
                className="h-auto py-10"
              />
            )}
            {unfoldDone && loadState === 'error' && (
              <div
                className="py-10 text-center text-xs"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {t('歌单获取失败，请重试')}
              </div>
            )}
            {unfoldDone && loadState === 'ready' && (
              <>
                
                {!createActive ? (
                  <button
                    type="button"
                    onClick={() => setCreateActive(true)}
                    className="flex w-full items-center gap-4 rounded-[var(--md-sys-radius-small)] py-2 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)]"
                  >
                    <span
                      className="flex h-[45px] w-[45px] shrink-0 items-center justify-center border-2"
                      style={{
                        borderColor:
                          'color-mix(in srgb, var(--md-sys-color-on-surface) 85%, transparent)',
                        color: 'var(--md-sys-color-on-surface)',
                      }}
                    >
                      <Plus className="h-5 w-5" />
                    </span>
                    <span
                      className="truncate text-sm font-bold"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      {t('创建新歌单并添加')}
                    </span>
                  </button>
                ) : (
                  
                  <div className="flex flex-col gap-2.5 py-2">
                    <input
                      type="text"
                      value={newTitle}
                      autoFocus
                      placeholder={t('请输入新歌单标题')}
                      onChange={(e) => setNewTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void createAndAdd()
                      }}
                      className="h-9 w-full border bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] px-2.5 text-xs outline-none"
                      style={{
                        borderColor:
                          'color-mix(in srgb, var(--md-sys-color-on-surface) 40%, transparent)',
                        color: 'var(--md-sys-color-on-surface)',
                      }}
                      onFocus={(e) => {
                        e.currentTarget.style.borderColor =
                          'var(--md-sys-color-on-surface)'
                      }}
                      onBlur={(e) => {
                        e.currentTarget.style.borderColor =
                          'color-mix(in srgb, var(--md-sys-color-on-surface) 40%, transparent)'
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => setPrivacy((v) => !v)}
                      className="flex items-center gap-1.5 text-xs transition-colors"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      <span
                        className="flex h-3.5 w-3.5 items-center justify-center border"
                        style={{
                          borderColor: 'var(--md-sys-color-on-surface)',
                          backgroundColor: privacy
                            ? 'var(--md-sys-color-on-surface)'
                            : 'transparent',
                          color: privacy
                            ? 'var(--md-sys-color-surface)'
                            : 'transparent',
                        }}
                      >
                        {privacy && (
                          <Check className="h-2.5 w-2.5" strokeWidth={3} />
                        )}
                      </span>
                      {t('设置为隐私歌单')}
                    </button>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={!newTitle.trim() || creating}
                        onClick={() => void createAndAdd()}
                        className="flex flex-1 items-center justify-center gap-1 rounded-[var(--md-sys-radius-small)] py-1.5 text-xs font-bold transition-opacity hover:opacity-85 disabled:opacity-40"
                        style={{
                          backgroundColor: 'var(--md-sys-color-primary)',
                          color: 'var(--md-sys-color-on-primary)',
                        }}
                      >
                        {creating && (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        )}
                        {t('完成')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCreateActive(false)
                          setNewTitle('')
                          setPrivacy(false)
                        }}
                        className="flex-1 rounded-[var(--md-sys-radius-small)] py-1.5 text-xs transition-colors hover:opacity-70"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {t('取消')}
                      </button>
                    </div>
                  </div>
                )}

                
                {playlists.map((item) => {
                  const adding = addingId === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={addingId != null}
                      onClick={() =>
                        void addToPlaylist(
                          item.id,
                          getPlaylistDisplayName(item)
                        )
                      }
                      className="flex w-full items-center gap-4 rounded-[var(--md-sys-radius-small)] py-2.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] disabled:opacity-70"
                    >
                      <span
                        className="h-[45px] w-[45px] shrink-0 overflow-hidden border"
                        style={{
                          borderColor:
                            'color-mix(in srgb, var(--md-sys-color-on-surface) 25%, transparent)',
                          backgroundColor:
                            'color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent)',
                        }}
                      >
                        {item.coverImgUrl ? (
                          <img
                            src={neteaseImageUrl(item.coverImgUrl, 90)}
                            onError={fallbackNcmAvatar}
                            alt=""
                            loading="lazy"
                            className="h-full w-full object-cover"
                          />
                        ) : null}
                      </span>
                      <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-sm font-bold">
                        <span
                          className="truncate"
                          style={{ color: 'var(--md-sys-color-on-surface)' }}
                        >
                          {getPlaylistDisplayName(item)}
                        </span>
                        {adding && (
                          <Loader2
                            className="h-3.5 w-3.5 shrink-0 animate-spin"
                            style={{ color: 'var(--md-sys-color-on-surface)' }}
                          />
                        )}
                      </span>
                    </button>
                  )
                })}
                {playlists.length === 0 && (
                  <div
                    className="py-8 text-center text-xs"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {t('暂无自建歌单')}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </CloudModal>
  )
}
