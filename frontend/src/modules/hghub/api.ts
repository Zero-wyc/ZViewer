/**
 * HPP 插件源（hghub）— API 客户端。
 *
 * 对接后端 /api/stream/hghub/*：
 *   GET    /plugins                插件清单（含停用的）
 *   POST   /plugins/import         导入（源码 / 地址 / 插件列表）
 *   PUT    /plugins/{id}           启停与设置
 *   DELETE /plugins/{id}           卸载
 *   GET    /search                 搜片
 *   GET    /detail                 详情（含分集）
 *   GET    /episodes               分集翻页
 *   POST   /resolve                解析播放（page 流由后端就地交给解析器）
 *
 * 选集返回 AniSubsEpisode 形状：AnimeSourceBrowser 是按这个形状写的，
 * 复用同一个浏览器组件比再造一套卡片/多选交互划算得多。
 */

import { apiFetch, getApiUrl } from '@/lib/api'
import { buildAntileechProxyUrl } from '@/lib/antileech-proxy-url'
import { t } from '@/i18n'
import type { MediaFormat } from '@/lib/mediaFormat'
import type {
  HghubDetail,
  HghubEpisode,
  HghubImportItem,
  HghubPlaybackParams,
  HghubPlugin,
  HghubPluginList,
  HghubResolvedSource,
  HghubSearchResult,
  HghubStream,
} from './types'
import type { AniSubsEpisode } from '@/modules/anisubs/types'

const getBaseUrl = () => `${getApiUrl()}/api/stream/hghub`

interface ErrorPayload {
  success?: boolean
  message?: string
  code?: string
}

/** 统一的失败构造：把后端的 code 挂到 Error 上，便于上层分流提示。 */
function toError(data: ErrorPayload, fallback: string): Error {
  const error = new Error(data.message || fallback)
  if (data.code) (error as Error & { code?: string }).code = data.code
  return error
}

/** 列出已安装插件。 */
export async function listHghubPlugins(): Promise<HghubPluginList> {
  const res = await apiFetch(`${getBaseUrl()}/plugins`)
  const data = (await res.json()) as ErrorPayload & {
    available?: boolean
    root?: string
    plugins?: HghubPlugin[]
  }
  if (!res.ok || !data.success) {
    throw toError(data, t('获取插件列表失败'))
  }
  return {
    available: data.available === true,
    root: data.root || '',
    plugins: Array.isArray(data.plugins) ? data.plugins : [],
  }
}

/** 导入插件：贴源码或给地址（地址里是插件列表时后端会自动展开）。 */
export async function importHghubPlugin(input: {
  code?: string
  url?: string
  dryRun?: boolean
}): Promise<{ imported: HghubImportItem[]; preview?: HghubImportItem }> {
  const res = await apiFetch(`${getBaseUrl()}/plugins/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  const data = (await res.json()) as ErrorPayload & {
    imported?: HghubImportItem[]
    plugin?: HghubImportItem
  }
  if (!res.ok || !data.success) {
    throw toError(data, t('导入插件失败'))
  }
  if (input.dryRun) {
    return { imported: [], preview: data.plugin }
  }
  return { imported: Array.isArray(data.imported) ? data.imported : [] }
}

/** 启停插件 / 保存它的设置值。 */
export async function updateHghubPlugin(
  id: string,
  body: { enabled?: boolean; settings?: Record<string, unknown> }
): Promise<void> {
  const res = await apiFetch(
    `${getBaseUrl()}/plugins/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
  )
  const data = (await res.json()) as ErrorPayload
  if (!res.ok || !data.success) {
    throw toError(data, t('更新插件失败'))
  }
}

/** 卸载插件（连同它的存储与设置）。 */
export async function deleteHghubPlugin(id: string): Promise<void> {
  const res = await apiFetch(
    `${getBaseUrl()}/plugins/${encodeURIComponent(id)}`,
    { method: 'DELETE' }
  )
  const data = (await res.json()) as ErrorPayload
  if (!res.ok || !data.success) {
    throw toError(data, t('删除插件失败'))
  }
}

/**
 * 可供搜片的数据源插件（解析器不提供内容列表，不进下拉）。
 *
 * 走 /sources 而不是 /plugins：后者是管理员视图（含停用插件与设置项），
 * 普通房主调它会被 403，点片面板直接变成「没有可用插件」。
 */
export async function getHghubSources(): Promise<
  { id: string; name: string }[]
> {
  const res = await apiFetch(`${getBaseUrl()}/sources`)
  const data = (await res.json()) as ErrorPayload & {
    sources?: { id: string; name: string }[]
  }
  if (!res.ok || !data.success || !Array.isArray(data.sources)) {
    throw toError(data, t('获取插件列表失败'))
  }
  return data.sources
}

/** 搜索。 */
export async function searchHghub(
  plugin: string,
  keyword: string
): Promise<HghubSearchResult[]> {
  const res = await apiFetch(
    `${getBaseUrl()}/search?plugin=${encodeURIComponent(plugin)}&keyword=${encodeURIComponent(keyword)}`
  )
  // 后端字段是 plugin / pluginName（与 HPP 的「条目只在插件内唯一」对齐），
  // 前端统一成 source / sourceName——AnimeSourceBrowser 按 source 路由。
  type WireResult = Omit<HghubSearchResult, 'source' | 'sourceName'> & {
    plugin?: string
    pluginName?: string
  }
  const data = (await res.json()) as ErrorPayload & {
    results?: WireResult[]
  }
  if (!res.ok || !data.success || !Array.isArray(data.results)) {
    throw toError(data, t('搜索失败'))
  }
  // 后端已经回填 plugin / pluginName；这里再兜一次，避免旧后端少字段导致卡片
  // 上「来源」为空、选集时路由到错误的插件。
  return data.results.map((item) => ({
    id: item.id,
    title: item.title,
    cover: item.cover,
    description: item.description,
    type: item.type,
    year: item.year,
    source: item.plugin || plugin,
    sourceName: item.pluginName,
  }))
}

/** 取详情。 */
export async function getHghubDetail(
  plugin: string,
  mediaId: string
): Promise<HghubDetail> {
  const res = await apiFetch(
    `${getBaseUrl()}/detail?plugin=${encodeURIComponent(plugin)}&id=${encodeURIComponent(mediaId)}`
  )
  const data = (await res.json()) as ErrorPayload & { detail?: HghubDetail }
  if (!res.ok || !data.success || !data.detail) {
    throw toError(data, t('获取详情失败'))
  }
  return data.detail
}

/** 分集翻页（playlists[].next 非空时才有必要）。 */
async function listHghubEpisodes(
  plugin: string,
  mediaId: string,
  playlistId: string,
  cursor: string
): Promise<{ episodes: HghubEpisode[]; next: string }> {
  const params = new URLSearchParams({
    plugin,
    mediaId,
    playlistId,
  })
  if (cursor) params.set('cursor', cursor)
  const res = await apiFetch(`${getBaseUrl()}/episodes?${params.toString()}`)
  const data = (await res.json()) as ErrorPayload & {
    episodes?: HghubEpisode[]
    next?: string
  }
  if (!res.ok || !data.success) {
    throw toError(data, t('获取分集失败'))
  }
  return {
    episodes: Array.isArray(data.episodes) ? data.episodes : [],
    next: data.next || '',
  }
}

/** 一页最多翻这么多次，防止上游游标不收敛把请求打爆。 */
const MAX_EPISODE_PAGES = 10

/**
 * 取选集（拍平成 AnimeSourceBrowser 认的 AniSubsEpisode）。
 *
 * id 用 `playlistId::episodeId`：HPP 的 episode.id 只在播放列表内唯一，
 * 多线路源的同一集会有多个条目，拍平后必须靠复合 id 区分。
 */
export async function getHghubEpisodes(
  plugin: string,
  mediaId: string
): Promise<AniSubsEpisode[]> {
  const detail = await getHghubDetail(plugin, mediaId)
  const playlists = detail.playlists || []
  const out: AniSubsEpisode[] = []

  for (const playlist of playlists) {
    let episodes = playlist.episodes || []
    let cursor = playlist.next || ''
    let pages = 0
    while (cursor && pages < MAX_EPISODE_PAGES) {
      const page = await listHghubEpisodes(plugin, mediaId, playlist.id, cursor)
      episodes = episodes.concat(page.episodes)
      cursor = page.next
      pages += 1
    }

    for (const episode of episodes) {
      const label = episode.label || episode.title || String(episode.index)
      // 多线路时把线路名带上，否则「第 1 集」会出现好几条一模一样的卡片。
      const title =
        playlists.length > 1 && playlist.label
          ? `${playlist.label} ${label}`
          : label
      out.push({
        id: `${playlist.id}::${episode.id}`,
        title,
        episodeNumber: episode.episodeNumber ?? episode.index,
        playbackParams: {
          mediaId,
          playlistId: playlist.id,
          episodeId: episode.id,
        },
      })
    }
  }
  return out
}

/**
 * 把 HPP 的 format 归一成播放引擎认的容器格式。
 *
 * `progressive` 在 HPP 里表示「普通视频文件」，落到播放引擎就是 mp4 直链；
 * 归一不了的一律 unknown，交给引擎自己探测，别在这里猜。
 */
function toMediaFormat(format?: string): MediaFormat {
  switch (format) {
    case 'hls':
      return 'hls'
    case 'dash':
      return 'dash'
    case 'progressive':
      return 'mp4'
    case 'mp4':
    case 'flv':
    case 'mkv':
    case 'webm':
      return format
    default:
      return 'unknown'
  }
}

/** 挑一条能播的流：优先 media，其次按声明顺序。 */
function pickStream(streams: HghubStream[]): HghubStream | null {
  const playable = streams.filter((stream) => stream.kind !== 'external')
  const media = playable.find((stream) => (stream.kind || 'media') === 'media')
  return media || playable[0] || null
}

/**
 * 构造服务器中转地址（影片级「服务器中转」开关打开时用）。
 *
 * 与 anisubs / kazumi / cms 同一实现：一律相对路径，让每个客户端都访问自己
 * 可达的同源后端。
 */
export function buildHghubProxyUrl(
  url: string,
  headers?: Record<string, string>,
  force = true
): string {
  return buildAntileechProxyUrl('hghub', url, headers, {
    force,
    relative: true,
  })
}

/**
 * 解析播放地址。
 *
 * page 流（只有播放页）由后端就地交给解析器插件，前端拿到的永远是可直接播放的
 * 地址——协议规定这一步属于宿主职责，不该漏到界面层。
 */
export async function resolveHghubEpisode(
  plugin: string,
  params: HghubPlaybackParams,
  reason: 'play' | 'preload' | 'refresh' = 'play'
): Promise<HghubResolvedSource> {
  const res = await apiFetch(`${getBaseUrl()}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      plugin,
      mediaId: params.mediaId,
      episodeId: params.episodeId,
      playlistId: params.playlistId,
      serverId: params.serverId,
      reason,
    }),
  })
  const data = (await res.json()) as ErrorPayload & {
    streams?: HghubStream[]
  }
  if (!res.ok || !data.success || !Array.isArray(data.streams)) {
    throw toError(data, t('解析播放地址失败'))
  }
  const stream = pickStream(data.streams)
  if (!stream) {
    throw new Error(t('该来源没有返回可播放地址'))
  }
  return {
    url: stream.url,
    headers: stream.headers,
    format: toMediaFormat(stream.format),
    streams: data.streams,
  }
}
