import { create } from 'zustand'
import { apiFetch, safeJson } from '@/lib/api'
import type {
  ResolvedSource,
  QualityOption,
} from '@/modules/movie-source/resolveSource'
import type { BilibiliVideoPage } from '@/modules/bilibili/types'
import type { MediaFormat } from '@/lib/mediaFormat'
import type { WatchTogetherState } from '@/modules/sync-playback/types'
import type { AniSubsEpisode } from '@/modules/anisubs/types'
import type { CmsSourceMeta } from '@/modules/cms/types'
import { useMusicStore } from '@/modules/music/store'
import {
  DEFAULT_MOVIE_PERMISSION,
  type MoviePermission,
} from './moviePermission'
import { t } from '@/i18n'

/**
 * ani-subs 源元数据：播放时用 sourceId 与 episode 重新解析地址
 * 视频 URL 带短期 token/signature，刷新后不能沿用
 */
export interface AniSubsSourceMeta {
  sourceId: string
  episode: AniSubsEpisode
  originalTitle: string
}

/** Kazumi 源元数据：与 AniSubsSourceMeta 同构，靠 kind 区分，播放时重新解析直链 */
export interface KazumiSourceMeta extends AniSubsSourceMeta {
  kind: 'kazumi'
}

/** AniCh 源元数据：与 AniSubsSourceMeta 同构，播放时按 bangumiId/episode 重新解析线路 */
export interface AnichSourceMeta extends AniSubsSourceMeta {
  kind: 'anich'
  /** 手动选中的线路 ID；缺省表示自动挑选最优可达线路 */
  lineId?: string
  /** 所选线路的序号与简短标签，线路列表未加载时用于展示 */
  lineIndex?: number
  lineLabel?: string
}

/** HPP 插件源元数据：条目 id 仅在插件内唯一，播放需带插件身份重新解析 */
export interface HghubSourceMeta {
  kind: 'hghub'
  /** 插件 id（meta.id） */
  plugin: string
  mediaId: string
  episodeId: string
  playlistId?: string
  serverId?: string
  originalTitle?: string
}

/** 爬虫源元数据：播放地址带时效签名，必须用 pageUrl 重新解析 */
export interface CrawlerSourceMeta {
  kind: 'crawler'
  /** 后端校验要求此字段存在，复用详情页地址 */
  sourceId: string
  /** 搜索结果里的详情页/播放页地址，用于重新解析 */
  pageUrl: string
  site?: string
  ruleId?: string
  title?: string
  /** 引擎返回的请求头（Referer/UA 等），重解析失败时使用 */
  headers?: Record<string, string>
  /** 站点支持的清晰度档位名，供播放器选择 */
  qualities?: string[]
  /** 当前选中的清晰度档位名，缺省表示只有一档或未选择 */
  quality?: string
}

/** 影片元数据联合类型（ani-subs / Kazumi / CMS / 爬虫引擎） */
export type MovieSourceMeta =
  | AniSubsSourceMeta
  | KazumiSourceMeta
  | AnichSourceMeta
  | CmsSourceMeta
  | CrawlerSourceMeta
  | HghubSourceMeta

function jsonHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json' }
}

export interface Viewer {
  socketId: string
  userId?: number
  /** 游客身份：逐人点片权限对游客按它记账（登录用户为空） */
  guestId?: string
  username?: string
  // socket.data.role: 'root' | 'admin' | 'user' | 'guest'
  role?: string
  // 是否禁言，由房主端基于 mutedViewerIds 计算
  muted?: boolean
}

export type RoomMode = 'screen-share' | 'watch-together' | 'listen-together'
export type ShareMethod = 'webrtc' | 'stream-push'

/** OBS 推流状态 */
export type StreamStatus = 'live' | 'offline' | 'unknown'

export interface RoomSettings {
  password: string | null
  maxViewers: number
  requireApproval: boolean
}

export type MovieSourceType =
  | 'bilibili'
  | 'mp4'
  | 'webdav'
  | 'ftp'
  | 'openlist'
  | 'smb'
  | 'anime'
  | 'cms'
  | string

export interface Movie {
  id: number
  sourceType: MovieSourceType
  title: string
  url: string
  cover?: string | null
  order?: number
  createdAt: string
  updatedAt?: string
  serverUrl?: string | null
  path?: string | null
  username?: string | null
  directLink?: boolean
  /** 数据源影片的服务器中转模式：false 直连源站（默认），true 一律经服务器 */
  serverProxy?: boolean
  /** 影片级浏览器播放引擎（playsvideo）开关：false 时强制原生直连播放 */
  playsvideoEnabled?: boolean
  /** 仅允许 CLI 模式（B站 番剧/影视）：全房间各自连接 CLI 观看 */
  cliOnly?: boolean
  /** Emby/Jellyfin 专属：是否存在多版本；false 时影片卡不渲染清晰度选择框 */
  multiVersion?: boolean
  // 前端解析得到的临时字段，不持久化到后端
  cid?: number
  duration?: number
  videoUrl?: string
  audioUrl?: string
  videoCodec?: string
  audioCodec?: string
  /** 媒体容器格式，FTP/WebDAV/OpenList 可能返回浏览器不支持的格式 */
  format?: MediaFormat
  quality?: string
  currentQn?: number
  acceptQuality?: { id: number; label: string; resolution?: string }[]
  /** 多 P 视频的分集列表，单 P 时为 undefined */
  pages?: BilibiliVideoPage[]
  /** 当前分集序号，从 1 开始，默认 1 */
  currentPage?: number
  /** 番剧/采集源影片元数据，播放时重新解析短时效或带防盗链的 URL */
  sourceMeta?: MovieSourceMeta | null
}

export interface MovieDto {
  id: number
  roomId: string
  url: string
  title: string
  cover: string | null
  source: string | null
  audioUrl: string | null
  format: string | null
  videoCodec: string | null
  audioCodec: string | null
  duration: number | null
  cid: number | null
  currentQn: number | null
  acceptQuality: { id: number; label: string; resolution?: string }[] | null
  pages:
    | {
        page: number
        cid: number
        part: string
        duration: number
        epId?: number
        badge?: string
        /** Emby/Jellyfin 剧集卡：分集 itemId（切集解析用） */
        path?: string
        /** Emby/Jellyfin 剧集卡：分集所属挂载 ID */
        mountId?: number
      }[]
    | null
  currentPage: number | null
  serverUrl: string | null
  path: string | null
  username: string | null
  directLink: boolean
  /** 数据源影片的服务器中转模式：false 直连源站（默认），true 一律经服务器 */
  serverProxy?: boolean
  /** 影片级浏览器播放引擎（playsvideo）开关 */
  playsvideoEnabled?: boolean
  /** 仅允许 CLI 模式（B站 番剧/影视）：全房间各自连接 CLI 观看 */
  cliOnly?: boolean
  /** Emby/Jellyfin 专属：是否存在多版本；false 时不渲染清晰度选择框 */
  multiVersion?: boolean
  /** 影片源元数据，播放时重新解析地址用 */
  sourceMeta: MovieSourceMeta | null
  order: number
  createdAt: string
  updatedAt: string
}

export function mapDtoToMovie(dto: MovieDto): Movie {
  const sourceType = (dto.source as MovieSourceType) || 'mp4'
  return {
    id: dto.id,
    sourceType,
    title: dto.title,
    url: dto.url,
    cover: dto.cover,
    order: dto.order,
    serverUrl: dto.serverUrl,
    path: dto.path,
    username: dto.username,
    directLink: dto.directLink,
    serverProxy: dto.serverProxy === true,
    playsvideoEnabled: dto.playsvideoEnabled !== false,
    cliOnly: dto.cliOnly === true,
    multiVersion: dto.multiVersion === true,
    audioUrl: dto.audioUrl ?? undefined,
    format: (dto.format as Movie['format']) ?? undefined,
    videoCodec: dto.videoCodec ?? undefined,
    audioCodec: dto.audioCodec ?? undefined,
    duration: dto.duration ?? undefined,
    cid: dto.cid ?? undefined,
    currentQn: dto.currentQn ?? undefined,
    acceptQuality: dto.acceptQuality ?? undefined,
    pages: dto.pages ?? undefined,
    currentPage: dto.currentPage ?? undefined,
    sourceMeta: dto.sourceMeta ?? null,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  }
}

async function parseResponse<T>(res: Response): Promise<T> {
  const data = await safeJson<T>(res, {} as T)
  return data
}

export type { WatchTogetherState }

/** 预览播放请求：外部组件写入 store，useWatchTogether 消费后调用 previewPlay */
export interface PreviewPlayRequest {
  url: string
  title?: string
  sourceType?: string
  format?: MediaFormat
  audioUrl?: string
  videoCodec?: string
  audioCodec?: string
  headers?: Record<string, string>
  duration?: number
  /** 影片级浏览器播放引擎（playsvideo）开关：false 时强制原生直连播放 */
  playsvideoEnabled?: boolean
  /** 关闭数据源中转时，清单及分片均直接请求源站。 */
  noProxyFallback?: boolean
}

interface RoomState {
  roomId: string
  roomName: string
  password: string
  maxViewers: number
  mode: RoomMode
  /**
   * 当前活跃房间 ID：进房设置，明确退出时清除，导航到其他页面时保留
   * 非房间页面据此显示「回到房间」入口
   */
  activeRoomId: string | null
  setActiveRoomId: (id: string | null) => void
  // 投屏模式（mode === 'screen-share'）下的子模式
  shareMethod: ShareMethod
  viewers: Viewer[]
  // 被禁言观众 userId 列表（仅房主维护，观众端不展示）
  mutedViewerIds: number[]
  /**
   * 房管 userId 列表（全员同步）：进房由 moderators-changed 下发，变更时广播
   * 可管理影片与成员，不能转交房主或修改房间设置
   */
  moderators: number[]
  setModerators: (moderators: number[]) => void
  /**
   * 游客房管 socketId 列表（全员同步）：游客无 userId，随 moderators-changed 下发
   * 断线即失效，判断房管需同时看两份名单
   */
  guestModerators: string[]
  setGuestModerators: (socketIds: string[]) => void
  // 房间运行时设置（密码/上限/审批开关）
  roomSettings: RoomSettings
  /** 一起看「允许成员点片」房间级权限（房主设置，全员同步） */
  moviePermission: MoviePermission
  isSharing: boolean
  isPaused: boolean
  watchTogether: WatchTogetherState
  movies: Movie[]
  currentMovieId: number | null
  pendingQualityChange: { movieId: number; resolved: ResolvedSource } | null
  /** 观众本地 CLI 切换的清晰度结果：仅影响当前客户端，不广播 */
  viewerCliResolvedSource: { movieId: number; resolved: ResolvedSource } | null
  setViewerCliResolvedSource: (
    value: { movieId: number; resolved: ResolvedSource } | null
  ) => void
  /** 当前影片要求 CLI 但本机未连接时非空：播放器显示安装引导而不挂载源 */
  viewerCliRequiredMovieId: number | null
  setViewerCliRequiredMovieId: (movieId: number | null) => void
  /** 待处理的预览播放请求，MoviePushPanel 触发，useWatchTogether 消费 */
  pendingPreviewPlay: PreviewPlayRequest | null
  /** B站 重新解析计数器：每次递增都能被消费，连续触发不会丢失 */
  pendingReloadBilibili: number
  /** 观众端源重载计数器：切换 CLI 等本地代理设置后重新 attach 当前源 */
  pendingViewerSourceReload: number
  /**
   * 影片级播放设置变更后的源重载计数器，仅当前影片被改动时递增
   * 设置由 updateMovie 落库广播，这里只让画面按新设置重新挂载
   */
  pendingMovieSourceReload: number
  /**
   * MSE 重新加载（seek 到未缓冲区域）：期间进度条显示 reloadTargetTime
   * 纯 UI 状态，房主与观众各自维护
   */
  isReloading: boolean
  reloadTargetTime: number | null
  /**
   * 缓冲下载进度（房主/观众共享）：m4s 下载到 IndexedDB 期间非空
   * 由 useWatchTogether 与 useViewerStateSync 写入
   */
  bufferProgress: {
    downloaded: number
    total: number
    title: string
  } | null
  setBufferProgress: (
    progress: { downloaded: number; total: number; title: string } | null
  ) => void
  /** 房主端自动通过 seek / 暂停 / 继续播放申请，供两个面板共享 */
  autoApproveRequests: boolean
  /** 自动连播：房主端 ended 后播放下一部；纯本地状态，观众端不生效 */
  autoContinueEnabled: boolean
  setAutoContinueEnabled: (enabled: boolean) => void
  /**
   * 观众端房主离线标记：canControl = isHost || hostOffline，心跳不再拉回 isPlaying
   * 由 host-disconnected / sharer-ready 事件与心跳、请求状态 ack 的 hostOnline 驱动
   */
  hostOffline: boolean
  setHostOffline: (offline: boolean) => void
  /**
   * OBS 推流状态：live 已收到推流，offline 未收到或已结束，unknown 未收到 stream-status
   * 集中维护，供 SharePage、WatchPage、StreamStatusPanel 共享
   */
  streamStatus: StreamStatus
  setStreamStatus: (status: StreamStatus) => void
  /** OBS 推流密钥，与 roomId 分离，用于推流码与 HTTP-FLV 拉流 URL */
  streamKey: string | null
  setStreamKey: (key: string | null) => void
  setReloadingState: (isReloading: boolean, targetTime: number | null) => void
  toggleAutoApproveRequests: () => void
  /** 退出房间：清除 activeRoomId 并重置房间状态，区别于仅导航离开页面 */
  exitRoom: () => void
  setRoomId: (id: string) => void
  setRoomName: (name: string) => void
  setPassword: (password: string) => void
  setMaxViewers: (max: number) => void
  setMode: (mode: RoomMode) => void
  setShareMethod: (method: ShareMethod) => void
  addViewer: (viewer: Viewer) => void
  removeViewer: (viewerSocketId: string) => void
  /** 观众在房间内改了昵称：就地更新显示名（不新增/不重排） */
  renameViewer: (viewerSocketId: string, username: string) => void
  setViewers: (viewers: Viewer[]) => void
  setMutedViewerIds: (ids: number[]) => void
  addMutedViewer: (userId: number) => void
  removeMutedViewer: (userId: number) => void
  setRoomSettings: (settings: Partial<RoomSettings>) => void
  setMoviePermission: (permission: MoviePermission) => void
  setIsSharing: (value: boolean) => void
  setIsPaused: (value: boolean) => void
  setWatchTogether: (state: Partial<WatchTogetherState>) => void
  setMovies: (movies: Movie[]) => void
  setCurrentMovieId: (id: number | null) => void
  setPendingQualityChange: (
    value: { movieId: number; resolved: ResolvedSource } | null
  ) => void
  setPendingPreviewPlay: (value: PreviewPlayRequest | null) => void
  /** 触发 B站 重新解析，计数器递增 */
  triggerReloadBilibili: () => void
  /** 触发观众端重新 attach 当前源，计数器递增 */
  triggerViewerSourceReload: () => void
  /** 触发房主端按影片级播放设置重新解析并重挂载当前源，计数器递增 */
  triggerMovieSourceReload: () => void
  reset: () => void
  fetchMovies: (roomId: string) => Promise<void>
  addMovie: (
    roomId: string,
    payload: {
      url: string
      title: string
      cover?: string
      source?: string
      audioUrl?: string
      format?: string
      videoCodec?: string
      audioCodec?: string
      duration?: number
      cid?: number
      currentQn?: number
      acceptQuality?: { id: number; label: string; resolution?: string }[]
      pages?:
        | {
            page: number
            cid: number
            part: string
            duration: number
            epId?: number
            badge?: string
            /** Emby/Jellyfin 剧集卡：分集 itemId（切集解析用） */
            path?: string
            /** Emby/Jellyfin 剧集卡：分集所属挂载 ID */
            mountId?: number
          }[]
        | null
      currentPage?: number
      serverUrl?: string
      /** 锚定挂载 ID：同服务器多挂载时后端按此绑定对应凭证 */
      sourceMountId?: number
      path?: string
      username?: string
      password?: string
      directLink?: boolean
      /** 数据源影片服务器中转模式：true 时媒体流一律经服务器 */
      serverProxy?: boolean
      /** Emby/Jellyfin 专属：是否存在多版本；false 时不渲染清晰度选择框 */
      multiVersion?: boolean
      /** 影片级浏览器播放引擎（playsvideo）开关：false 时强制原生直连播放 */
      playsvideoEnabled?: boolean
      sourceMeta?: MovieSourceMeta | null
    }
  ) => Promise<ReturnType<typeof mapDtoToMovie> | undefined>
  updateMovie: (
    roomId: string,
    movieId: number,
    payload: {
      url?: string
      title?: string
      cover?: string | null
      order?: number
      audioUrl?: string
      format?: string
      videoCodec?: string
      audioCodec?: string
      duration?: number
      cid?: number
      currentQn?: number
      acceptQuality?: QualityOption[]
      pages?:
        | {
            page: number
            cid: number
            part: string
            duration: number
            epId?: number
            badge?: string
            /** Emby/Jellyfin 剧集卡：分集 itemId（切集解析用） */
            path?: string
            /** Emby/Jellyfin 剧集卡：分集所属挂载 ID */
            mountId?: number
          }[]
        | null
      currentPage?: number
      serverUrl?: string
      path?: string
      username?: string
      password?: string
      directLink?: boolean
      /** 数据源影片服务器中转模式：true 时媒体流一律经服务器 */
      serverProxy?: boolean
      sourceMeta?: MovieSourceMeta | null
      /** 仅允许 CLI 模式（B站 番剧/影视） */
      cliOnly?: boolean
      /** Emby/Jellyfin 专属：是否存在多版本；false 时不渲染清晰度选择框 */
      multiVersion?: boolean
    }
  ) => Promise<void>
  removeMovie: (roomId: string, movieId: number) => Promise<void>
  /** 清空房间全部影片（REST 删除 + 本地清理当前播放指针） */
  clearMovies: (roomId: string) => Promise<void>
  reorderMovies: (roomId: string, orderedIds: number[]) => Promise<void>
}

const defaultState = {
  roomId: '',
  roomName: '',
  password: '',
  maxViewers: 10,
  mode: 'watch-together' as RoomMode,
  activeRoomId: null as string | null,
  shareMethod: 'webrtc' as ShareMethod,
  viewers: [],
  mutedViewerIds: [] as number[],
  moderators: [] as number[],
  guestModerators: [] as string[],
  roomSettings: {
    password: null as string | null,
    maxViewers: 10,
    requireApproval: true,
  } as RoomSettings,
  moviePermission: { ...DEFAULT_MOVIE_PERMISSION },
  isSharing: false,
  isPaused: false,
  watchTogether: {
    sourceUrl: '',
    sourceType: 'url' as const,
    isPlaying: false,
    currentTime: 0,
    playbackRate: 1,
    duration: 0,
  },
  movies: [],
  currentMovieId: null,
  pendingQualityChange: null,
  viewerCliResolvedSource: null,
  viewerCliRequiredMovieId: null,
  pendingPreviewPlay: null,
  pendingReloadBilibili: 0,
  pendingViewerSourceReload: 0,
  pendingMovieSourceReload: 0,
  isReloading: false,
  reloadTargetTime: null,
  bufferProgress: null as {
    downloaded: number
    total: number
    title: string
  } | null,
  autoApproveRequests: true,
  autoContinueEnabled: false,
  hostOffline: false,
  streamStatus: 'unknown' as StreamStatus,
  streamKey: null,
}

export const useRoomStore = create<RoomState>((set, get) => ({
  ...defaultState,
  setRoomId: (id) => set({ roomId: id }),
  setRoomName: (name) => set({ roomName: name }),
  setModerators: (moderators) => set({ moderators }),
  setGuestModerators: (guestModerators) => set({ guestModerators }),
  setPassword: (password) => set({ password }),
  setMaxViewers: (max) => set({ maxViewers: max }),
  setMode: (mode) => set({ mode }),
  setShareMethod: (method) => set({ shareMethod: method }),
  setStreamStatus: (status) => set({ streamStatus: status }),
  setStreamKey: (key) => set({ streamKey: key }),
  addViewer: (viewer) =>
    set((state) => {
      if (state.viewers.some((v) => v.socketId === viewer.socketId)) {
        return {}
      }
      const muted =
        viewer.userId != null
          ? state.mutedViewerIds.includes(viewer.userId)
          : false
      return { viewers: [...state.viewers, { ...viewer, muted }] }
    }),
  removeViewer: (socketId) =>
    set((state) => ({
      viewers: state.viewers.filter((v) => v.socketId !== socketId),
    })),
  renameViewer: (socketId, username) =>
    set((state) => ({
      viewers: state.viewers.map((v) =>
        v.socketId === socketId ? { ...v, username } : v
      ),
    })),
  setViewers: (viewers) =>
    set((state) => ({
      viewers: viewers.map((v) => ({
        ...v,
        muted:
          v.userId != null ? state.mutedViewerIds.includes(v.userId) : false,
      })),
    })),
  setMutedViewerIds: (ids) =>
    set((state) => ({
      mutedViewerIds: ids,
      viewers: state.viewers.map((v) => ({
        ...v,
        muted: v.userId != null ? ids.includes(v.userId) : false,
      })),
    })),
  addMutedViewer: (userId) =>
    set((state) => {
      if (state.mutedViewerIds.includes(userId)) return {}
      const ids = [...state.mutedViewerIds, userId]
      return {
        mutedViewerIds: ids,
        viewers: state.viewers.map((v) => ({
          ...v,
          muted: v.userId != null ? ids.includes(v.userId) : false,
        })),
      }
    }),
  removeMutedViewer: (userId) =>
    set((state) => {
      if (!state.mutedViewerIds.includes(userId)) return {}
      const ids = state.mutedViewerIds.filter((id) => id !== userId)
      return {
        mutedViewerIds: ids,
        viewers: state.viewers.map((v) => ({
          ...v,
          muted: v.userId != null ? ids.includes(v.userId) : false,
        })),
      }
    }),
  setRoomSettings: (settings) =>
    set((state) => ({
      roomSettings: { ...state.roomSettings, ...settings },
      // 顶层字段与 roomSettings 同步
      ...(settings.maxViewers !== undefined
        ? { maxViewers: settings.maxViewers }
        : {}),
      ...(settings.password !== undefined
        ? { password: settings.password ?? '' }
        : {}),
    })),
  setMoviePermission: (permission) => set({ moviePermission: permission }),
  setIsSharing: (value) => set({ isSharing: value }),
  setIsPaused: (value) => set({ isPaused: value }),
  setWatchTogether: (updates) =>
    set((state) => ({
      watchTogether: { ...state.watchTogether, ...updates },
    })),
  setMovies: (movies) => set({ movies }),
  setCurrentMovieId: (id) => set({ currentMovieId: id }),
  setPendingQualityChange: (value) => set({ pendingQualityChange: value }),
  setViewerCliResolvedSource: (value) =>
    set({ viewerCliResolvedSource: value }),
  setViewerCliRequiredMovieId: (movieId) =>
    set({ viewerCliRequiredMovieId: movieId }),
  setPendingPreviewPlay: (value) => set({ pendingPreviewPlay: value }),
  triggerReloadBilibili: () =>
    set((state) => ({
      pendingReloadBilibili: state.pendingReloadBilibili + 1,
    })),
  triggerViewerSourceReload: () =>
    set((state) => ({
      pendingViewerSourceReload: state.pendingViewerSourceReload + 1,
    })),
  triggerMovieSourceReload: () =>
    set((state) => ({
      pendingMovieSourceReload: state.pendingMovieSourceReload + 1,
    })),
  setReloadingState: (isReloading, targetTime) =>
    set({ isReloading, reloadTargetTime: targetTime }),
  setBufferProgress: (progress) => set({ bufferProgress: progress }),
  toggleAutoApproveRequests: () =>
    set((state) => ({ autoApproveRequests: !state.autoApproveRequests })),
  setAutoContinueEnabled: (enabled) => set({ autoContinueEnabled: enabled }),
  setHostOffline: (offline) => set({ hostOffline: offline }),
  setActiveRoomId: (id) => set({ activeRoomId: id }),
  exitRoom: () => {
    set({ ...defaultState })
    // 同步重置音乐状态，避免带入下一房间
    useMusicStore.getState().reset()
  },
  reset: () => {
    set({ ...defaultState })
    // 同步重置音乐状态
    useMusicStore.getState().reset()
  },

  // 写操作成功后由后端广播 movie-list 刷新本地 state
  // 失败时抛出错误，调用方提示且不更新本地 state
  fetchMovies: async (roomId) => {
    const res = await apiFetch(
      `/api/rooms/${encodeURIComponent(roomId)}/movies`
    )
    const data = await parseResponse<{
      success: boolean
      message?: string
      movies?: MovieDto[]
    }>(res)
    if (!res.ok || !data.success || !Array.isArray(data.movies)) {
      throw new Error(data.message || t('获取影片列表失败'))
    }
    set({ movies: data.movies.map(mapDtoToMovie) })
  },

  addMovie: async (roomId, payload) => {
    const res = await apiFetch(
      `/api/rooms/${encodeURIComponent(roomId)}/movies`,
      {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      }
    )
    const data = await parseResponse<{
      success: boolean
      message?: string
      movie?: MovieDto
    }>(res)
    if (!res.ok || !data.success) {
      throw new Error(data.message || t('新增影片失败'))
    }
    // 本地 state 等 movie-list 广播刷新；返回带 id 的影片供调用方持久化解析偏好
    return data.movie ? mapDtoToMovie(data.movie) : undefined
  },

  updateMovie: async (roomId, movieId, payload) => {
    const res = await apiFetch(
      `/api/rooms/${encodeURIComponent(roomId)}/movies/${movieId}`,
      {
        method: 'PUT',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      }
    )
    const data = await parseResponse<{ success: boolean; message?: string }>(
      res
    )
    if (!res.ok || !data.success) {
      throw new Error(data.message || t('更新影片失败'))
    }
    // 本地 state 等 movie-list 广播刷新
  },

  removeMovie: async (roomId, movieId) => {
    const res = await apiFetch(
      `/api/rooms/${encodeURIComponent(roomId)}/movies/${movieId}`,
      {
        method: 'DELETE',
      }
    )
    const data = await parseResponse<{ success: boolean; message?: string }>(
      res
    )
    if (!res.ok || !data.success) {
      throw new Error(data.message || t('删除影片失败'))
    }
    // 后端 REST 删除不会广播 current-movie 事件，需要本地清理
    if (get().currentMovieId === movieId) {
      set({ currentMovieId: null })
    }
  },

  clearMovies: async (roomId) => {
    const res = await apiFetch(
      `/api/rooms/${encodeURIComponent(roomId)}/movies`,
      {
        method: 'DELETE',
      }
    )
    const data = await parseResponse<{
      success: boolean
      message?: string
      removed?: number
    }>(res)
    if (!res.ok || !data.success) {
      throw new Error(data.message || t('清空影片失败'))
    }
    // 后端 REST 删除不会广播 current-movie 事件，需要本地清理
    set({ currentMovieId: null })
  },

  reorderMovies: async (roomId, orderedIds) => {
    const res = await apiFetch(
      `/api/rooms/${encodeURIComponent(roomId)}/movies/reorder`,
      {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ orderedIds }),
      }
    )
    const data = await parseResponse<{ success: boolean; message?: string }>(
      res
    )
    if (!res.ok || !data.success) {
      throw new Error(data.message || t('重排序失败'))
    }
    // 本地 state 等 movie-list 广播刷新
  },
}))
