/**
 * 我的音乐页：左栏歌单 / 收藏列表，右侧详情。
 * 页面不滚，左右两区各自内滚；手机端切换为库列表 / 详情全宽视图。
 * 歌单详情首屏 100 首，滚动到底追加下一页。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ListMusic } from 'lucide-react'
import type { Socket } from 'socket.io-client'
import { apiGet } from '../musicApi'
import { message } from '@/components/ui/message'
import { LoadingLine } from '@/components/ui/LoadingLine'
import { useMusicStore } from '../store'
import { songToUpsertItem, useQueueAdd } from '../hooks/useQueueAdd'
import { useMusicPlayer } from '../hooks/useMusicPlayer'
import { useIsMobile } from '@/hooks/useMediaQuery'
import type { NcmSong } from '../types'
import { SongRow } from '../components/SongRow'
import { cn, formatDurationMs } from '@/lib/utils'
import { MusicLoginGate, PageBlockHeader } from './MusicLoginGate'
import { MusicDailyPanel } from './MusicDailyPage'
import { t } from '@/i18n'

export interface MusicMyPageProps {
  socket: Socket | null
  roomId?: string
  /** 队列管理权限（房主/房管）才能添加歌曲 */
  canManage: boolean
}

/** 一级 Tab：歌单 / 收藏 */
const TYPE_ONE = ['歌单', '收藏'] as const

/** 二级子 Tab，随一级切换 */
const TYPE_TWO: Record<number, string[]> = {
  0: ['我创建的', '我收藏的'],
  1: ['专辑', '歌手', 'MV', '电台'],
}

/** 详情弹窗展开动画与四角白点闪烁 */
const INTRODUCE_STYLE = `
@keyframes zen-introduce-in {
  0% { width: 0; height: 0; padding: 0; }
  50% { width: 700px; height: 0; padding: 0 60px; }
  100% { width: 700px; height: 400px; padding: 30px 60px; }
}
@keyframes zen-introduce-corner {
  0% { opacity: 0; }
  10% { opacity: 1; }
  20% { opacity: 0; }
  30% { opacity: 1; }
  40% { opacity: 0; }
  50% { opacity: 1; }
  60% { opacity: 0; }
  70% { opacity: 1; }
  80% { opacity: 0; }
  90% { opacity: 0; }
  100% { opacity: 1; }
}
@keyframes zen-introduce-close {
  0% { opacity: 0; }
  100% { opacity: 1; }
}
`

/** CDN 图片：http 升级 https 并加尺寸参数 */
function cdnImg(url: string | undefined, size = 128): string {
  if (!url) return ''
  const https = url.replace('http://', 'https://')
  return `${https}?param=${size}y${size}`
}

/** 毫秒时间戳 → YYYY-MM-DD */
function formatDate(ts: number | undefined): string {
  if (!Number.isFinite(ts) || !ts) return ''
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}

/** /user/playlist 条目 */
interface UserPlaylistItem {
  id: number
  name: string
  coverImgUrl?: string
  trackCount?: number
  specialType?: number
  creator?: { nickname?: string }
}

/** 收藏专辑条目（/album/sublist） */
interface SubAlbumItem {
  id: number
  name: string
  picUrl?: string
  artists?: Array<{ name?: string }>
}

/** 收藏歌手条目（/artist/sublist） */
interface SubArtistItem {
  id: number
  name: string
  img1v1Url?: string
  picUrl?: string
  size?: number
  alias?: string[]
}

/** 收藏 MV 条目（/mv/sublist） */
interface SubMvItem {
  id: number
  name: string
  coverUrl?: string
  picUrl?: string
  durationMs?: number
  artists?: Array<{ name?: string }>
  creator?: Array<{ userName?: string }>
}

/** 收藏电台条目（/dj/sublist） */
interface SubRadioItem {
  id: number
  name: string
  picUrl?: string
  programCount?: number
  dj?: { nickname?: string }
}

/** 歌单详情单页大小：100 */
const PLAYLIST_PAGE_SIZE = 100

/** /playlist/track/all、/album、/artists 返回的歌曲条目 */
interface PlaylistTrackItem {
  id: number
  name: string
  ar?: Array<{ name?: string }>
  al?: { name?: string; picUrl?: string }
  dt?: number
  fee?: number
}

/** 按请求 id 顺序重排 song/detail 响应（返回顺序不保证一致） */
function orderByIds(
  ids: number[],
  songs: PlaylistTrackItem[]
): PlaylistTrackItem[] {
  const byId = new Map(songs.map((s) => [s.id, s]))
  const ordered = ids
    .map((id) => byId.get(id))
    .filter((s): s is PlaylistTrackItem => s != null)
  return ordered
}

function mapTrack(song: PlaylistTrackItem): NcmSong {
  return {
    songId: song.id,
    name: song.name,
    artist: (song.ar ?? [])
      .map((a) => a.name)
      .filter(Boolean)
      .join(' / '),
    album: song.al?.name ?? '',
    cover: song.al?.picUrl ?? '',
    durationMs: song.dt ?? 0,
    vip: song.fee === 1 || song.fee === 4,
  }
}

/** 右侧详情状态（歌单 / 专辑 / 歌手 / 每日推荐） */
interface DetailState {
  kind: 'playlist' | 'album' | 'artist' | 'rec'
  id: number
  name: string
  cover?: string
  /** 副信息（如「N 首」或歌手别名） */
  info?: string
}

/** 详情附加展示数据 */
interface DetailMeta {
  /** 右上时间标签（「创建时间 2020-08-12」/「发行时间 …」） */
  timeLabel?: string
  /** 数量行覆盖文本（歌手页「N首歌 · M张专辑 · K个MV」） */
  numText?: string
  /** 创建者 / 歌手别名行 */
  creator?: string
  /** 查看详情弹窗的描述文本 */
  description?: string
}

export function MusicMyPage({ socket, roomId, canManage }: MusicMyPageProps) {
  const loginStatus = useMusicStore((s) => s.loginStatus)
  // 手机端改为库列表 / 详情两视图切换，避免 262px 左栏挤压详情
  const isMobile = useIsMobile()

  const [listType1, setListType1] = useState(0)
  const [listType2, setListType2] = useState(0)

  const [createdPlaylists, setCreatedPlaylists] = useState<UserPlaylistItem[]>(
    []
  )
  const [subscribedPlaylists, setSubscribedPlaylists] = useState<
    UserPlaylistItem[]
  >([])
  const [playlistsLoading, setPlaylistsLoading] = useState(false)
  /** 登录后待打开的「我喜欢的音乐」歌单 */
  const [favoritePlaylist, setFavoritePlaylist] =
    useState<UserPlaylistItem | null>(null)
  /** 仅判定挂载时刻的跨页跳转目标，存在时默认详情让位 */
  const hasPendingOnMountRef = useRef(
    !!useMusicStore.getState().pendingMyDetail ||
      !!useMusicStore.getState().pendingAlbumDetail
  )

  const [subAlbums, setSubAlbums] = useState<SubAlbumItem[]>([])
  const [subArtists, setSubArtists] = useState<SubArtistItem[]>([])
  const [subMvs, setSubMvs] = useState<SubMvItem[]>([])
  const [subRadios, setSubRadios] = useState<SubRadioItem[]>([])
  const [subLoading, setSubLoading] = useState(false)
  const subLoadedRef = useRef(false)

  const [detail, setDetail] = useState<DetailState | null>(null)
  const [detailMeta, setDetailMeta] = useState<DetailMeta | null>(null)
  const [detailSongs, setDetailSongs] = useState<NcmSong[]>([])
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailHasMore, setDetailHasMore] = useState(false)
  const [detailLoadingMore, setDetailLoadingMore] = useState(false)
  /** 追加加载防重入（IntersectionObserver 可能多次触发） */
  const loadingMoreRef = useRef(false)
  const [detailHydration, setDetailHydration] = useState<{
    total: number
    loaded: number
    status: 'idle' | 'loading' | 'completed' | 'failed'
  }>({ total: 0, loaded: 0, status: 'idle' })
  /** 详情代际令牌：切换详情时作废旧请求的结果 */
  const detailTokenRef = useRef(0)
  /** 红心歌单的 likelist id 缓存，原生分页受限时按批取 song/detail */
  const likedIdsRef = useRef<{ id: number; ids: number[] } | null>(null)
  /** 滚动哨兵：进入视口追加下一页 */
  const sentinelRef = useRef<HTMLDivElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)

  const [history, setHistory] = useState<{
    list: DetailState[]
    index: number
  }>({ list: [], index: -1 })

  const [filterKeyword, setFilterKeyword] = useState('')
  const [introOpen, setIntroOpen] = useState(false)

  const { add } = useQueueAdd(socket, roomId, canManage)
  const { playSong } = useMusicPlayer()

  const handlePlayNow = (song: NcmSong) => {
    if (song.vip && !loginStatus.loggedIn) return
    if (!roomId) {
      message.error(t('未连接房间'))
      return
    }
    add(songToUpsertItem(song))
    playSong({
      id: -1,
      roomId,
      songId: song.songId,
      name: song.name,
      artist: song.artist,
      album: song.album,
      cover: song.cover,
      durationMs: song.durationMs,
      vip: song.vip,
      order: 0,
      addedBy: '',
    })
  }

  /** 登录 uid 缓存，红心歌单回退路径复用 */
  const userUidRef = useRef<number | null>(null)
  useEffect(() => {
    if (!loginStatus.loggedIn) return
    let cancelled = false
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 登录态驱动的外部数据请求，loading 置位与请求同步发起
    setPlaylistsLoading(true)
    void (async () => {
      try {
        const acc = await apiGet<{
          profile?: { userId?: number; nickname?: string }
        }>('/api/music/ncm/user/account')
        const uid = acc.data?.profile?.userId
        if (!uid) throw new Error(t('获取网易云账号失败'))
        if (!cancelled) userUidRef.current = uid
        const [pl, sub, like] = await Promise.all([
          apiGet<{ playlist?: UserPlaylistItem[] }>(
            `/api/music/ncm/user/playlist?uid=${uid}`
          ),
          apiGet<{
            createdPlaylistCount?: number
            subPlaylistCount?: number
          }>('/api/music/ncm/user/subcount'),
          apiGet<{ ids?: number[] }>(
            `/api/music/ncm/likelist?uid=${uid}`
          ).catch(() => ({ data: undefined })),
        ])
        if (cancelled) return
        const all = Array.isArray(pl.data?.playlist) ? pl.data.playlist : []
        const createdCount = sub.data?.createdPlaylistCount ?? all.length
        const created = all.slice(0, createdCount)
        const subscribed = all.slice(createdCount)
        // specialType 为 5 或同名歌单的 trackCount 用 likelist 长度覆盖
        const likeCount = Array.isArray(like.data?.ids)
          ? like.data.ids.length
          : null
        const markFavorite = (list: UserPlaylistItem[]) =>
          list.map((item) =>
            likeCount != null &&
            (item.specialType === 5 || item.name === '我喜欢的音乐')
              ? { ...item, trackCount: likeCount }
              : item
          )
        setCreatedPlaylists(markFavorite(created))
        setSubscribedPlaylists(markFavorite(subscribed))
        // 挂载时无跨页跳转目标才设默认歌单
        const favorite =
          markFavorite(created).find(
            (p) => p.specialType === 5 || p.name === '我喜欢的音乐'
          ) ??
          markFavorite(subscribed).find(
            (p) => p.specialType === 5 || p.name === '我喜欢的音乐'
          )
        if (favorite && !hasPendingOnMountRef.current) {
          setFavoritePlaylist(favorite)
        }
      } catch (err) {
        console.error('[MusicMyPage] 我的音乐获取失败:', err)
        if (!cancelled) {
          message.error(t('我的音乐获取失败，请稍后重试'))
        }
      } finally {
        if (!cancelled) setPlaylistsLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [loginStatus.loggedIn])

  /** 切一级 Tab 时重置二级并按需加载收藏 */
  const handleType1 = useCallback((type: number) => {
    setListType1(type)
    setListType2(0)
    if (type === 1 && !subLoadedRef.current) {
      subLoadedRef.current = true
      setSubLoading(true)
      void (async () => {
        try {
          const [albums, artists, mvs, radios] = await Promise.all([
            apiGet<{ data?: { data?: SubAlbumItem[] } }>(
              '/api/music/ncm/album/sublist?limit=100'
            ).catch(() => ({ data: undefined })),
            apiGet<{ data?: SubArtistItem[] }>(
              '/api/music/ncm/artist/sublist'
            ).catch(() => ({ data: undefined })),
            apiGet<{ data?: SubMvItem[] }>('/api/music/ncm/mv/sublist').catch(
              () => ({ data: undefined })
            ),
            apiGet<{ djRadios?: SubRadioItem[] }>(
              '/api/music/ncm/dj/sublist?limit=50'
            ).catch(() => ({ data: undefined })),
          ])
          setSubAlbums(
            Array.isArray(albums.data?.data?.data) ? albums.data.data.data : []
          )
          setSubArtists(
            Array.isArray(artists.data?.data) ? artists.data.data : []
          )
          setSubMvs(Array.isArray(mvs.data?.data) ? mvs.data.data : [])
          setSubRadios(
            Array.isArray(radios.data?.djRadios) ? radios.data.djRadios : []
          )
        } catch (err) {
          console.error('[MusicMyPage] 收藏列表获取失败:', err)
        } finally {
          setSubLoading(false)
        }
      })()
    }
  }, [])

  /** 加载详情：歌单首屏 100 首，后续滚动追加 */
  const loadDetail = useCallback(
    (d: DetailState) => {
      // 推进代际令牌，作废旧详情的异步请求结果
      const token = ++detailTokenRef.current
      setDetail(d)
      setDetailMeta(null)
      setDetailSongs([])
      setDetailHasMore(false)
      setDetailHydration({ total: 0, loaded: 0, status: 'idle' })
      setFilterKeyword('')
      setIntroOpen(false)
      if (d.kind === 'rec') {
        // 每日推荐：数据由 MusicDailyPanel 组件自行拉取加载
        return
      }
      setDetailLoading(true)
      setDetailLoadingMore(false)
      loadingMoreRef.current = false
      void (async () => {
        try {
          if (d.kind === 'playlist') {
            const [trackRes, infoRes] = await Promise.all([
              apiGet<{
                songs?: PlaylistTrackItem[]
                total?: number
              }>(
                `/api/music/ncm/playlist/track/all?id=${d.id}&limit=${PLAYLIST_PAGE_SIZE}&offset=0`
              ),
              apiGet<{
                playlist?: {
                  createTime?: number
                  creator?: { nickname?: string }
                  description?: string
                  coverImgUrl?: string
                }
              }>(`/api/music/ncm/playlist/detail?id=${d.id}`).catch(() => ({
                data: undefined,
              })),
            ])
            if (!Array.isArray(trackRes.data?.songs))
              throw new Error(t('歌单详情获取失败'))
            if (token !== detailTokenRef.current) return
            const songs = trackRes.data.songs
              .map(mapTrack)
              .filter((s) => s.songId > 0)
            setDetailSongs(songs)
            // total 取 /playlist/detail 的 trackCount；/playlist/track/all 无 total 字段
            const total = Number.isFinite(infoRes.data?.playlist?.trackCount)
              ? (infoRes.data?.playlist?.trackCount ?? 0)
              : Number.isFinite(trackRes.data?.total)
                ? (trackRes.data?.total ?? 0)
                : 0
            const pl = infoRes.data?.playlist
            setDetailMeta({
              timeLabel: pl?.createTime ? formatDate(pl.createTime) : undefined,
              creator: pl?.creator?.nickname,
              description: pl?.description,
            })
            // 跨页跳转可能不带封面，用 /playlist/detail 的 coverImgUrl 回填
            const plCover = pl?.coverImgUrl
            if (plCover) {
              setDetail((prev) =>
                prev && !prev.cover
                  ? { ...prev, cover: cdnImg(plCover, 300) }
                  : prev
              )
            }
            // specialType=5 主歌单的 trackIds / tracks 被限制，offset 分页取不到后续页
            // 改用 likelist 红心 id + song/detail 分批补齐；track/all 无 total，不能据此判完成
            const knownMeta = [
              ...createdPlaylists,
              ...subscribedPlaylists,
            ].find((p) => p.id === d.id)
            const isLikedList =
              knownMeta?.specialType === 5 ||
              knownMeta?.name === '我喜欢的音乐' ||
              songs.length === 0
            if (isLikedList) {
              // uid 优先取登录缓存，缺失时重新请求
              let uid = userUidRef.current
              if (!uid) {
                const acc = await apiGet<{
                  profile?: { userId?: number; nickname?: string }
                }>('/api/music/ncm/user/account').catch(() => ({ data: null }))
                uid = acc.data?.profile?.userId ?? null
              }
              const likeRes = uid
                ? await apiGet<{ ids?: number[] }>(
                    `/api/music/ncm/likelist?uid=${uid}`
                  ).catch(() => ({ data: undefined }))
                : { data: undefined }
              const likeIds = Array.isArray(likeRes.data?.ids)
                ? likeRes.data.ids
                : []
              // 首屏保持 track/all 的原生顺序；红心 id 缓存仅在原生分页受限时补齐
              if (likeIds.length === 0) {
                // 红心列表缺失时交由滚动哨兵追加
                setDetailHydration({
                  total: total || songs.length,
                  loaded: songs.length,
                  status: 'failed',
                })
                setDetailHasMore(true)
                return
              }
              likedIdsRef.current = { id: d.id, ids: likeIds }
              setDetailHasMore(likeIds.length > songs.length)
              setDetailHydration({
                total: likeIds.length || total,
                loaded: songs.length,
                status: songs.length > 0 ? 'completed' : 'failed',
              })
              return
            }

            // 普通歌单由滚动哨兵按 offset 追加
            setDetailHasMore(total > songs.length && songs.length > 0)
            setDetailHydration({
              total: total || songs.length,
              loaded: songs.length,
              status: 'completed',
            })
          } else if (d.kind === 'album') {
            // /album 在部分登录态下会截断 songs，走后端 /album/full 补齐
            const { data } = await apiGet<{
              album?: {
                name?: string
                picUrl?: string
                publishTime?: number
                description?: string
                artists?: Array<{ name?: string }>
              }
              songs?: PlaylistTrackItem[]
            }>(`/api/music/album/full?id=${d.id}`)
            if (!Array.isArray(data?.songs))
              throw new Error(t('专辑详情获取失败'))
            setDetailSongs(data.songs.map(mapTrack).filter((s) => s.songId > 0))
            const alb = data?.album
            setDetailMeta({
              timeLabel: alb?.publishTime
                ? formatDate(alb.publishTime)
                : undefined,
              creator: (alb?.artists ?? [])
                .map((a) => a.name)
                .filter(Boolean)
                .join(' / '),
              description: alb?.description,
            })
          } else {
            const { data } = await apiGet<{
              artist?: {
                name?: string
                img1v1Url?: string
                alias?: string[]
                musicSize?: number
                albumSize?: number
                mvSize?: number
                briefDesc?: string
              }
              hotSongs?: PlaylistTrackItem[]
            }>(`/api/music/ncm/artists?id=${d.id}`)
            if (!Array.isArray(data?.hotSongs))
              throw new Error(t('歌手热门单曲获取失败'))
            setDetailSongs(
              data.hotSongs.map(mapTrack).filter((s) => s.songId > 0)
            )
            const art = data?.artist
            setDetailMeta({
              creator: (art?.alias ?? []).filter(Boolean).join(' · '),
              numText:
                art != null
                  ? t('{{value}}首歌 · {{value2}}张专辑 · {{value3}}个MV', {
                      value: art.musicSize ?? 0,
                      value2: art.albumSize ?? 0,
                      value3: art.mvSize ?? 0,
                    })
                  : undefined,
              description: art?.briefDesc,
            })
          }
        } catch (err) {
          console.error('[MusicMyPage] 详情获取失败:', err)
          message.error(t('详情获取失败，请稍后重试'))
        } finally {
          setDetailLoading(false)
        }
      })()
      // 回退路径依赖歌单元数据里的 specialType / name
    },
    [createdPlaylists, subscribedPlaylists]
  )

  /** 打开详情：截断前进分支并压入历史栈 */
  const openDetail = useCallback(
    (d: DetailState) => {
      setHistory((prev) => {
        const list = prev.list.slice(0, prev.index + 1)
        list.push(d)
        return { list, index: list.length - 1 }
      })
      loadDetail(d)
    },
    [loadDetail]
  )

  // 消费跨页待打开的专辑详情，取出后立即清空防重复打开
  const pendingAlbumDetail = useMusicStore((s) => s.pendingAlbumDetail)
  const setPendingAlbumDetail = useMusicStore((s) => s.setPendingAlbumDetail)
  // 主页卡片跨页打开目标
  const pendingMyDetail = useMusicStore((s) => s.pendingMyDetail)
  const setPendingMyDetail = useMusicStore((s) => s.setPendingMyDetail)
  useEffect(() => {
    if (!pendingAlbumDetail) return
    const target = pendingAlbumDetail
    setPendingAlbumDetail(null)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 外部跳转目标消费，打开详情触发数据加载
    openDetail({
      kind: 'album',
      id: target.id,
      name: target.name,
      cover: target.cover,
    })
  }, [pendingAlbumDetail, setPendingAlbumDetail, openDetail])
  useEffect(() => {
    if (!pendingMyDetail) return
    const target = pendingMyDetail
    setPendingMyDetail(null)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 外部跳转目标消费，打开详情触发数据加载
    openDetail(target)
  }, [pendingMyDetail, setPendingMyDetail, openDetail])

  // 默认歌单目标一次性消费
  useEffect(() => {
    if (!favoritePlaylist) return
    const target = favoritePlaylist
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 默认目标消费，打开详情触发数据加载
    setFavoritePlaylist(null)
    openDetail({
      kind: 'playlist',
      id: target.id,
      name: target.name,
      cover: cdnImg(target.coverImgUrl, 300),
      info: t('{{value}} 首', { value: target.trackCount ?? 0 }),
    })
  }, [favoritePlaylist, openDetail])

  /** 后退：加载历史上一条，不压栈 */
  const goBack = useCallback(() => {
    if (history.index <= 0) return
    const index = history.index - 1
    setHistory({ ...history, index })
    loadDetail(history.list[index])
  }, [history, loadDetail])

  /** 前进：加载历史下一条，不压栈 */
  const goForward = useCallback(() => {
    if (history.index >= history.list.length - 1) return
    const index = history.index + 1
    setHistory({ ...history, index })
    loadDetail(history.list[index])
  }, [history, loadDetail])

  /** 滚动追加下一页：红心歌单按 id 分片取 song/detail，普通歌单走 offset 分页 */
  const loadMoreDetail = useCallback(async () => {
    const d = detail
    if (!d || d.kind !== 'playlist' || !detailHasMore || loadingMoreRef.current)
      return
    loadingMoreRef.current = true
    setDetailLoadingMore(true)
    try {
      const offset = detailSongs.length
      let next: NcmSong[] = []
      // 优先原生 offset 分页保序；主歌单后续页为空时按红心 id 补齐
      if (likedIdsRef.current && likedIdsRef.current.id === d.id) {
        const likeIds = likedIdsRef.current.ids
        const native = await apiGet<{
          songs?: PlaylistTrackItem[]
          total?: number
        }>(
          `/api/music/ncm/playlist/track/all?id=${d.id}&limit=${PLAYLIST_PAGE_SIZE}&offset=${offset}`
        ).catch(() => ({ data: undefined }))
        if (Array.isArray(native.data?.songs) && native.data.songs.length > 0) {
          next = native.data.songs.map(mapTrack).filter((s) => s.songId > 0)
          setDetailHasMore(
            offset + next.length < likeIds.length && next.length > 0
          )
          setDetailHydration((prev) => ({
            ...prev,
            loaded: offset + next.length,
            status: 'completed',
          }))
        } else {
          // likelist 按红心时间排序，原生分页受限时退化为该顺序
          const loadedIds = new Set(detailSongs.map((s) => s.songId))
          const remaining = likeIds.filter((id) => !loadedIds.has(id))
          if (remaining.length === 0) {
            setDetailHasMore(false)
            setDetailHydration((prev) => ({ ...prev, status: 'completed' }))
            return
          }
          const batchIds = remaining.slice(0, PLAYLIST_PAGE_SIZE)
          const { data } = await apiGet<{
            songs?: PlaylistTrackItem[]
          }>(`/api/music/ncm/song/detail?ids=${batchIds.join(',')}`)
          if (!Array.isArray(data?.songs))
            throw new Error(t('歌单详情追加加载失败'))
          next = orderByIds(batchIds, data.songs).map(mapTrack)
          setDetailHasMore(remaining.length > PLAYLIST_PAGE_SIZE)
          setDetailHydration((prev) => ({
            ...prev,
            loaded: likeIds.length - remaining.length + next.length,
            status: 'completed',
          }))
        }
      } else {
        const { data } = await apiGet<{
          songs?: PlaylistTrackItem[]
          total?: number
        }>(
          `/api/music/ncm/playlist/track/all?id=${d.id}&limit=${PLAYLIST_PAGE_SIZE}&offset=${offset}`
        )
        if (!Array.isArray(data?.songs))
          throw new Error(t('歌单详情追加加载失败'))
        next = data.songs.map(mapTrack).filter((s) => s.songId > 0)
        const total = detailHydration.total
        setDetailHasMore(offset + next.length < total && next.length > 0)
        setDetailHydration((prev) => ({
          ...prev,
          loaded: offset + next.length,
          status: 'completed',
        }))
      }
      setDetailSongs((prev) => [...prev, ...next])
    } catch (err) {
      console.error('[MusicMyPage] 歌单追加加载失败:', err)
      message.error(t('加载更多歌曲失败，请稍后重试'))
    } finally {
      loadingMoreRef.current = false
      setDetailLoadingMore(false)
    }
  }, [detail, detailHasMore, detailSongs, detailHydration.total])

  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !detailHasMore) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMoreDetail()
      },
      { rootMargin: '400px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [detailHasMore, loadMoreDetail])

  useEffect(() => {
    const el = listScrollRef.current
    if (el) el.scrollTop = 0
  }, [detail?.id])

  const handlePlayAll = useCallback(() => {
    if (!canManage) {
      message.info(t('仅房主 / 房管可添加队列'))
      return
    }
    if (detailSongs.length === 0) return
    detailSongs.forEach((s) => add(songToUpsertItem(s)))
    message.success(
      t('已加入 {{length}} 首到队列', { length: detailSongs.length })
    )
  }, [canManage, detailSongs, add])

  if (!loginStatus.loggedIn) {
    return (
      <div className="flex min-h-full flex-col px-6 pb-32 pt-6 md:px-8 max-md:px-4 max-md:pb-28 max-md:pt-4">
        <PageBlockHeader titleEN="MY MUSIC" titleCN={t('我的音乐')} />
        <MusicLoginGate hint={t('登录后查看我的歌单')} />
      </div>
    )
  }

  // 仅在已加载的歌曲中按名称 / 歌手过滤
  const kw = filterKeyword.trim().toLowerCase()
  const filteredSongs =
    kw === ''
      ? detailSongs
      : detailSongs.filter(
          (s) =>
            s.name.toLowerCase().includes(kw) ||
            s.artist.toLowerCase().includes(kw)
        )
  /** 歌手页显示 meta.numText，其余显示「共 N 首」 */
  const numText =
    detail?.kind === 'artist'
      ? (detailMeta?.numText ?? detail.info ?? '')
      : t('共{{value}}', {
          value:
            detail?.info ?? t('{{length}} 首', { length: detailSongs.length }),
        })

  const detailView =
    detail?.kind === 'rec' ? (
      <MusicDailyPanel socket={socket} roomId={roomId} canManage={canManage} />
    ) : detail ? (
      <div className="flex min-h-0 flex-1 flex-col">
        {/* 手机端「返回列表」直接回库列表，不走详情历史栈 */}
        <div className="ml-[-8px] flex h-8 shrink-0 items-center">
          <button
            type="button"
            onClick={goBack}
            disabled={history.index <= 0}
            className="mr-5 flex h-8 w-8 items-center justify-center p-2 text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90 disabled:opacity-45 disabled:hover:opacity-45 disabled:active:scale-100"
            title={t('后退')}
            aria-label={t('后退')}
          >
            <svg viewBox="0 0 1024 1024" className="h-4 w-4" aria-hidden="true">
              <path
                d="M716.608 1010.112L218.88 512.384 717.376 13.888l45.248 45.248-453.248 453.248 452.48 452.48z"
                fill="currentColor"
              />
            </svg>
          </button>
          <button
            type="button"
            onClick={goForward}
            disabled={history.index >= history.list.length - 1}
            className="flex h-8 w-8 items-center justify-center p-2 text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90 disabled:opacity-45 disabled:hover:opacity-45 disabled:active:scale-100"
            title={t('前进')}
            aria-label={t('前进')}
          >
            <svg viewBox="0 0 1024 1024" className="h-4 w-4" aria-hidden="true">
              <path
                d="M264.896 1010.112l497.728-497.728L264.128 13.888 218.88 59.136l453.248 453.248-452.48 452.48z"
                fill="currentColor"
              />
            </svg>
          </button>
          {isMobile && (
            <button
              type="button"
              onClick={() => setDetail(null)}
              className="ml-3 flex items-center gap-1 text-xs font-bold text-[var(--md-sys-color-on-surface)] transition-opacity active:opacity-60"
              title={t('返回歌单列表')}
            >
              <svg
                viewBox="0 0 1024 1024"
                className="h-3 w-3"
                aria-hidden="true"
              >
                <path
                  d="M716.608 1010.112L218.88 512.384 717.376 13.888l45.248 45.248-453.248 453.248 452.48 452.48z"
                  fill="currentColor"
                />
              </svg>
              {t('返回列表')}
            </button>
          )}
        </div>

        
        <div className="flex w-full shrink-0 justify-between">
          <div className="flex w-[calc(100%-130px)] min-w-0 items-start max-md:w-full">
            
            <div
              className="mr-2.5 h-[150px] w-[150px] shrink-0 overflow-hidden max-md:h-24 max-md:w-24"
              style={{
                border:
                  '0.5px solid color-mix(in srgb, var(--md-sys-color-on-surface) 18%, transparent)',
                boxShadow: '0 0 6px 1px rgba(0, 0, 0, 0.03)',
              }}
            >
              {detail.cover && (
                <img
                  src={detail.cover}
                  alt={detail.name}
                  className="h-full w-full object-cover"
                  draggable={false}
                />
              )}
            </div>
            
            <div className="flex min-w-0 flex-1 flex-col items-start justify-around self-stretch py-1">
              <h2
                className="line-clamp-2 w-[90%] break-all text-[22px] font-bold leading-tight text-[var(--md-sys-color-on-surface)]"
                title={detail.name}
              >
                {detail.name}
              </h2>
              <div className="w-full min-w-0">
                {detailMeta?.creator && (
                  <div className="truncate text-xs text-[var(--md-sys-color-on-surface)]">
                    {detailMeta.creator}
                  </div>
                )}
                <div className="truncate text-[11px] font-bold text-[var(--md-sys-color-on-surface-variant)]">
                  {numText}
                </div>
                
                <div className="mt-2.5 min-h-[34px] w-full" />
              </div>
            </div>
          </div>

          {/* 手机端隐藏右上角列，小屏放不下 130px */}
          <div className="flex w-[130px] shrink-0 flex-col items-stretch max-md:hidden">
            {(detail.kind !== 'artist' || detailMeta?.timeLabel) && (
              <div
                className="flex h-6 items-center justify-center whitespace-nowrap border px-1 text-[10px] font-bold text-[var(--md-sys-color-on-surface)]"
                style={{
                  borderColor: 'var(--md-sys-color-on-surface)',
                }}
                title={detail.kind === 'album' ? t('发行时间') : t('创建时间')}
              >
                {detail.kind === 'album' ? t('发行时间') : t('创建时间')}{' '}
                {detailMeta?.timeLabel ?? '—'}
              </div>
            )}
            <button
              type="button"
              className="mt-1.5 h-6 bg-[var(--md-sys-color-on-surface)] text-[10px] font-bold text-[var(--md-sys-color-surface)] transition-colors hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_80%,transparent)]"
              onClick={() => setIntroOpen(true)}
              title={t('查看详情')}
            >
              {t('查看详情')}
            </button>
            
            <div
              className="song-search-box mt-2 flex h-6 w-full items-center border px-2.5 transition-colors duration-200 hover:border-[var(--md-sys-color-on-surface)] focus-within:border-[var(--md-sys-color-on-surface)]"
              style={{
                borderColor: 'var(--md-sys-color-on-surface)',
                clipPath:
                  'polygon(0 0, calc(100% - 6px) 0, 100% 6px, 100% 100%, 6px 100%, 0 calc(100% - 6px))',
              }}
            >
              <span className="song-search-icon" aria-hidden="true" />
              <input
                value={filterKeyword}
                onChange={(e) => setFilterKeyword(e.target.value)}
                placeholder="SEARCH"
                aria-label={t('过滤歌曲')}
                className="min-w-0 flex-1 bg-transparent pl-[10px] text-xs tracking-[0.3px] outline-none focus:placeholder:text-transparent"
                style={{
                  color: 'var(--md-sys-color-on-surface)',
                  fontSize: 12,
                }}
              />
            </div>
          </div>
        </div>

        
        <div className="shrink-0 px-1 pt-[15px]">
          <div className="my-2.5 flex items-center">
            <button
              type="button"
              className="flex shrink-0 items-center transition-opacity hover:opacity-60"
              onClick={handlePlayAll}
              title={t('播放全部（加入队列）')}
            >
              
              <svg
                viewBox="0 0 200 200"
                className="h-[17px] w-[17px]"
                aria-hidden="true"
              >
                <path
                  d="M11.79,132L164.21,132L88,0L11.79,132Z "
                  transform="translate(0 12) rotate(90 88 88)"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={8}
                  style={{ color: 'var(--md-sys-color-on-surface)' }}
                />
              </svg>
              <span className="mx-[5px] whitespace-nowrap text-xs font-bold text-[var(--md-sys-color-on-surface)]">
                {t('播放全部')}
              </span>
            </button>
            <div
              className="h-px min-w-4 flex-1"
              style={{
                backgroundColor:
                  'color-mix(in srgb, var(--md-sys-color-on-surface) 35%, transparent)',
              }}
            />
            <span className="ml-1 text-[8px] font-bold tracking-widest text-[var(--md-sys-color-on-surface-variant)]">
              PLAYALL
            </span>
          </div>
        </div>

        {/* 内滚列表用 scrollbar-gutter stable 固定滚动条宽度 */}
        <div
          ref={listScrollRef}
          className="zen-scroll min-h-0 flex-1 overflow-y-auto pt-3"
          style={{ scrollbarGutter: 'stable' }}
        >
          {detailLoading && (
            <LoadingLine
              text={t('正在获取歌曲…')}
              spinnerClassName="h-3.5 w-3.5"
              className="h-auto justify-start px-2 py-3 text-sm"
            />
          )}
          {!detailLoading && filteredSongs.length === 0 && (
            <div className="flex flex-1 items-center justify-center py-10 text-sm text-[var(--md-sys-color-on-surface-variant)]">
              {kw !== '' ? t('未找到相关歌曲') : t('暂无歌曲')}
            </div>
          )}
          {filteredSongs.map((song, idx) => {
            return (
              <SongRow
                key={song.songId}
                index={idx + 1}
                name={song.name}
                artist={song.artist}
                cover={song.cover}
                duration={formatDurationMs(song.durationMs)}
                vip={song.vip}
                disabled={song.vip && !loginStatus.loggedIn}
                onPlayNow={() => handlePlayNow(song)}
                onRowDoubleClick={() =>
                  add(songToUpsertItem(song), {
                    afterCurrent: true,
                    notify: true,
                  })
                }
                rowTitle={t('双击添加到队列，hover 序号点击立即播放')}
              />
            )
          })}
          {/* 追加批次失败提示 */}
          {detailHydration.status === 'failed' && detailHydration.total > 0 && (
            <div className="flex h-12 items-center justify-center gap-2 text-sm text-[var(--md-sys-color-error)]">
              {t('部分歌曲加载失败，请稍后重试')}
            </div>
          )}
          {/* 哨兵进入视口前 400px 即追加下一页 */}
          {detailHasMore && (
            <div
              ref={sentinelRef}
              className="flex h-12 items-center justify-center gap-2 text-sm text-[var(--md-sys-color-on-surface-variant)]"
            >
              {detailLoadingMore ? (
                <LoadingLine
                  text={t('正在加载更多歌曲…')}
                  spinnerClassName="h-3.5 w-3.5"
                  className="h-auto text-sm"
                />
              ) : (
                <span>{t('继续下滑加载更多')}</span>
              )}
            </div>
          )}
        </div>

        
        <style>{INTRODUCE_STYLE}</style>
        {introOpen && (
          <div
            className="fixed left-1/2 top-1/2 z-[998] flex -translate-x-1/2 -translate-y-1/2 overflow-hidden"
            style={{
              backgroundColor: 'rgba(0, 0, 0, 0.66)',
              backdropFilter: 'blur(18px) saturate(120%)',
              WebkitBackdropFilter: 'blur(18px) saturate(120%)',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              boxShadow: '0 10px 30px rgba(0, 0, 0, 0.45)',
              width: 0,
              height: 0,
              padding: 0,
              animation:
                'zen-introduce-in 0.6s 0.3s cubic-bezier(0.3, 0.79, 0.55, 0.99) forwards',
            }}
            role="dialog"
            aria-label={t('详情描述')}
          >
            <div className="h-full w-full overflow-y-auto">
              <p className="text-sm font-semibold leading-relaxed text-white/90 [text-indent:2em]">
                {detailMeta?.description || t('暂无描述')}
              </p>
            </div>
            
            <span
              className="absolute -left-1 -top-1 h-[9px] w-[9px] bg-white/90 opacity-0"
              style={{ animation: 'zen-introduce-corner 0.4s forwards' }}
              aria-hidden="true"
            />
            <span
              className="absolute -right-1 -top-1 h-[9px] w-[9px] bg-white/90 opacity-0"
              style={{ animation: 'zen-introduce-corner 0.4s forwards' }}
              aria-hidden="true"
            />
            <span
              className="absolute -bottom-1 -right-1 h-[9px] w-[9px] bg-white/90 opacity-0"
              style={{ animation: 'zen-introduce-corner 0.4s forwards' }}
              aria-hidden="true"
            />
            <span
              className="absolute -bottom-1 -left-1 h-[9px] w-[9px] bg-white/90 opacity-0"
              style={{ animation: 'zen-introduce-corner 0.4s forwards' }}
              aria-hidden="true"
            />
            <button
              type="button"
              className="absolute right-[15px] top-[15px] h-6 w-6 opacity-0 transition-opacity hover:opacity-80"
              style={{ animation: 'zen-introduce-close 0.1s 0.6s forwards' }}
              onClick={() => setIntroOpen(false)}
              title={t('关闭')}
              aria-label={t('关闭详情')}
            >
              <svg
                viewBox="0 0 1024 1024"
                className="h-full w-full"
                aria-hidden="true"
              >
                <path
                  d="M576 512l277.333333 277.333333-64 64-277.333333-277.333333L234.666667 853.333333 170.666667 789.333333l277.333333-277.333333L170.666667 234.666667 234.666667 170.666667l277.333333 277.333333L789.333333 170.666667 853.333333 234.666667 576 512z"
                  fill="#ffffff"
                />
              </svg>
            </button>
          </div>
        )}
      </div>
    ) : (
      <MyMusicEmpty />
    )

  // 页面不滚，左右两区各自内滚；手机端按详情有无切换全宽视图
  return (
    <div className="flex h-full min-h-0 px-6 pt-6 md:px-8 max-md:px-3 max-md:pt-3">
      {/* 左栏 262px 静态布局，不用 sticky */}
      <div
        className={cn(
          'flex w-[262px] min-h-0 shrink-0 flex-col max-md:w-full',
          isMobile && detail && 'hidden'
        )}
      >
        
        <div className="shrink-0 pt-2.5">
          <div className="flex items-end gap-5 px-1 pb-1 text-base font-bold leading-none">
            {TYPE_ONE.map((label, i) => (
              <button
                key={label}
                type="button"
                onClick={() => handleType1(i)}
                className={cn(
                  'relative whitespace-nowrap pb-1.5 transition-colors duration-200',
                  listType1 === i
                    ? 'text-[var(--md-sys-color-on-surface)]'
                    : 'text-[var(--md-sys-color-on-surface-variant)]'
                )}
              >
                {label}
                
                <span
                  aria-hidden="true"
                  className={cn(
                    'absolute inset-x-0 bottom-0 h-[3px] transition-all duration-300',
                    listType1 === i ? 'w-full opacity-100' : 'w-0 opacity-0'
                  )}
                  style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
                />
              </button>
            ))}
          </div>
          
          <div
            className="h-px w-full"
            style={{
              backgroundColor:
                'color-mix(in srgb, var(--md-sys-color-on-surface) 35%, transparent)',
            }}
          />
          
          <div className="mt-1 flex items-center gap-2.5 px-1 text-xs font-bold">
            {(TYPE_TWO[listType1] ?? []).map((label, i) => (
              <button
                key={label}
                type="button"
                onClick={() => setListType2(i)}
                className={cn(
                  'whitespace-nowrap transition-colors duration-200',
                  listType2 === i
                    ? 'text-[var(--md-sys-color-on-surface)]'
                    : 'text-[var(--md-sys-color-on-surface-variant)]'
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* scrollbar-gutter stable 避免加载后滚动条出现导致宽度抖动 */}
        <div
          className="zen-scroll mt-1 min-h-0 flex-1 overflow-y-auto pb-[15px] pt-1"
          style={{ scrollbarGutter: 'stable' }}
        >
          
          {listType1 === 0 &&
            (playlistsLoading ? (
              <LoadingLine
                text={t('正在获取…')}
                spinnerClassName="h-3.5 w-3.5"
                className="h-auto justify-start px-2 py-3 text-sm"
              />
            ) : (listType2 === 0 ? createdPlaylists : subscribedPlaylists)
                .length === 0 ? (
              <LibraryEmptyHint
                text={
                  listType2 === 0 ? t('暂无创建的歌单') : t('暂无收藏的歌单')
                }
              />
            ) : (
              (listType2 === 0 ? createdPlaylists : subscribedPlaylists).map(
                (pl) => (
                  <LibraryItem
                    key={pl.id}
                    selected={
                      detail?.kind === 'playlist' && detail.id === pl.id
                    }
                    img={cdnImg(pl.coverImgUrl)}
                    name={pl.name}
                    info={t('{{value}} 首', { value: pl.trackCount ?? 0 })}
                    onClick={() =>
                      openDetail({
                        kind: 'playlist',
                        id: pl.id,
                        name: pl.name,
                        cover: cdnImg(pl.coverImgUrl, 300),
                        info: t('{{value}} 首', { value: pl.trackCount ?? 0 }),
                      })
                    }
                  />
                )
              )
            ))}

          
          {listType1 === 1 &&
            (subLoading ? (
              <LoadingLine
                text={t('正在获取…')}
                spinnerClassName="h-3.5 w-3.5"
                className="h-auto justify-start px-2 py-3 text-sm"
              />
            ) : listType2 === 0 ? (
              subAlbums.length === 0 ? (
                <LibraryEmptyHint text={t('暂无收藏的专辑')} />
              ) : (
                subAlbums.map((a) => (
                  <LibraryItem
                    key={a.id}
                    selected={detail?.kind === 'album' && detail.id === a.id}
                    img={cdnImg(a.picUrl)}
                    name={a.name}
                    info={(a.artists ?? [])
                      .map((x) => x.name)
                      .filter(Boolean)
                      .join(' / ')}
                    onClick={() =>
                      openDetail({
                        kind: 'album',
                        id: a.id,
                        name: a.name,
                        cover: cdnImg(a.picUrl, 300),
                      })
                    }
                  />
                ))
              )
            ) : listType2 === 1 ? (
              subArtists.length === 0 ? (
                <LibraryEmptyHint text={t('暂无收藏的歌手')} />
              ) : (
                subArtists.map((a) => (
                  <LibraryItem
                    key={a.id}
                    selected={detail?.kind === 'artist' && detail.id === a.id}
                    img={cdnImg(a.img1v1Url ?? a.picUrl)}
                    name={a.name}
                    info={
                      a.alias?.filter(Boolean).join(' / ') ||
                      t('{{value}} 首', { value: a.size ?? 0 })
                    }
                    onClick={() =>
                      openDetail({
                        kind: 'artist',
                        id: a.id,
                        name: a.name,
                        cover: cdnImg(a.img1v1Url ?? a.picUrl, 300),
                      })
                    }
                  />
                ))
              )
            ) : listType2 === 2 ? (
              subMvs.length === 0 ? (
                <LibraryEmptyHint text={t('暂无收藏的 MV')} />
              ) : (
                subMvs.map((m) => (
                  <LibraryItem
                    key={m.id}
                    selected={false}
                    img={cdnImg(m.coverUrl ?? m.picUrl)}
                    name={m.name}
                    info={
                      (
                        (m.artists ?? m.creator ?? []) as Array<{
                          name?: string
                          userName?: string
                        }>
                      )
                        .map((x) => x.name ?? x.userName)
                        .filter(Boolean)
                        .join(' / ') || 'MV'
                    }
                    onClick={() => {
                      // Web 端不支持 MV 播放
                      message.info(t('ZViewer 暂不支持播放 MV'))
                    }}
                  />
                ))
              )
            ) : subRadios.length === 0 ? (
              <LibraryEmptyHint text={t('暂无收藏的电台')} />
            ) : (
              subRadios.map((r) => (
                <LibraryItem
                  key={r.id}
                  selected={false}
                  img={cdnImg(r.picUrl)}
                  name={r.name}
                  info={
                    [
                      r.dj?.nickname,
                      r.programCount != null
                        ? t('{{programCount}} 期', {
                            programCount: r.programCount,
                          })
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ') || t('电台')
                  }
                  onClick={() => {
                    // 电台详情暂未接入
                    message.info(t('电台详情暂未接入'))
                  }}
                />
              ))
            ))}

          
        </div>
      </div>

      
      <div
        className={cn(
          'ml-[50px] flex min-h-0 min-w-0 flex-1 flex-col max-md:ml-0',
          isMobile && !detail && 'hidden'
        )}
      >
        {detailView}
      </div>
    </div>
  )
}

/** 歌单 / 收藏为空时的提示 */
function LibraryEmptyHint({ text }: { text: string }) {
  return (
    <div className="px-2 py-6 text-center text-xs text-[var(--md-sys-color-on-surface-variant)]">
      {text}
    </div>
  )
}

/** 左栏列表条目：hover / 选中时背景从左滑入 */
function LibraryItem({
  img,
  name,
  info,
  selected,
  onClick,
}: {
  img: string
  name: string
  info?: string
  selected: boolean
  onClick: () => void
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
      className="group relative flex cursor-pointer items-center overflow-hidden p-2"
      aria-selected={selected}
    >
      
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-0 -translate-x-full bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_5%,transparent)] will-change-transform transition-transform duration-1000 ease-[cubic-bezier(0.22,0.61,0.36,1)] group-hover:translate-x-0 group-hover:delay-200',
          selected && 'translate-x-0'
        )}
      />
      {img ? (
        <img
          src={img}
          alt=""
          className="relative mr-2.5 h-[50px] w-[50px] shrink-0 object-cover"
          style={{
            border:
              '0.5px solid color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent)',
          }}
          draggable={false}
          loading="lazy"
        />
      ) : (
        <div
          className="relative mr-2.5 flex h-[50px] w-[50px] shrink-0 items-center justify-center"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-on-surface) 6%, transparent)',
            border:
              '0.5px solid color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent)',
          }}
        >
          <ListMusic
            className="h-5 w-5 opacity-40"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          />
        </div>
      )}
      <div className="relative min-w-0 flex-1">
        <p className="truncate text-[15px] font-bold leading-snug text-[var(--md-sys-color-on-surface)]">
          {name}
        </p>
        {info && (
          <p className="truncate text-[11px] font-bold leading-snug text-[var(--md-sys-color-on-surface-variant)]">
            {info}
          </p>
        )}
      </div>
    </div>
  )
}

/** 右侧默认空态 */
function MyMusicEmpty() {
  return (
    <div className="flex min-h-[320px] flex-1 flex-col items-center justify-center gap-4">
      <div
        className="relative flex h-44 w-80 items-center justify-center"
        style={{
          border:
            '1px solid color-mix(in srgb, var(--md-sys-color-on-surface) 12%, transparent)',
        }}
      >
        
        <span
          className="absolute -left-[4.5px] -top-[4.5px] h-[9px] w-[9px]"
          style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
          aria-hidden="true"
        />
        <span
          className="absolute -right-[4.5px] -top-[4.5px] h-[9px] w-[9px]"
          style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
          aria-hidden="true"
        />
        <span
          className="absolute -bottom-[4.5px] -right-[4.5px] h-[9px] w-[9px]"
          style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
          aria-hidden="true"
        />
        <span
          className="absolute -bottom-[4.5px] -left-[4.5px] h-[9px] w-[9px]"
          style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
          aria-hidden="true"
        />
        
        <div
          className="lyric-nodata-grow absolute inset-8"
          style={{
            background:
              'linear-gradient(to top right, transparent calc(50% - 0.6px), var(--md-sys-color-on-surface), transparent calc(50% + 0.6px))',
          }}
          aria-hidden="true"
        />
        <span
          className="lyric-nodata-tip relative text-base font-bold tracking-widest text-[var(--md-sys-color-on-surface)]"
          style={{ color: 'var(--md-sys-color-on-surface)' }}
        >
          NONE
        </span>
      </div>
      <p className="text-xs text-[var(--md-sys-color-on-surface-variant)]">
        {t('从左侧选择歌单 / 专辑 / 歌手查看详情')}
      </p>
    </div>
  )
}
