/**
 * HPP（HGhub Plugin Protocol）插件源 — 类型定义。
 *
 * 与后端 internal/hghub 的 JSON 形状一一对应。字段只保留界面用得到的：
 * 内容模型的完整定义在 HGhub 的 docs/plugin-protocol/05-content-model.md。
 */

import type { MediaFormat } from '@/lib/mediaFormat'

/** 插件声明的用户设置项（宿主渲染成表单）。 */
export interface HghubSettingField {
  key: string
  type: 'text' | 'password' | 'switch' | 'number' | 'select'
  label: string
  description?: string
  default?: unknown
  placeholder?: string
  min?: number
  max?: number
  options?: { value: string; label: string }[]
}

/** 一个已安装插件。 */
export interface HghubPlugin {
  id: string
  name: string
  version: string
  /** source（数据源）或 resolver（解析器）。 */
  kind: 'source' | 'resolver'
  description?: string
  author?: string
  homepage?: string
  enabled: boolean
  sourceUrl?: string
  /** 解析器能处理的主机模式。 */
  matches?: string[]
  settings?: HghubSettingField[]
  settingsValues?: Record<string, unknown>
  updatedAt?: string
}

/** 插件列表响应。 */
export interface HghubPluginList {
  available: boolean
  root: string
  plugins: HghubPlugin[]
}

/** 导入结果里的一条。 */
export interface HghubImportItem {
  id?: string
  name?: string
  version?: string
  kind?: string
  warnings?: string[]
  error?: string
}

/**
 * 搜索结果（与 ani-subs / kazumi 的行同形，便于复用同一个浏览器组件）。
 *
 * source 是**插件 id**：通用浏览器组件按它路由「详情/选集」，聚合搜索时
 * 同一部作品可能来自多个插件，不能依赖下拉框当前选中项。
 */
export interface HghubSearchResult {
  id: string
  title: string
  cover?: string
  description?: string
  type?: string
  year?: number
  source: string
  sourceName?: string
}

/** 一集。 */
export interface HghubEpisode {
  id: string
  index: number
  label?: string
  title?: string
  season?: number
  episodeNumber?: number
  locked?: boolean
  lockReason?: string
}

/** 一套分集列表（不同片源 / 配音 / 花絮）。 */
export interface HghubPlaylist {
  id: string
  label?: string
  kind?: string
  episodes: HghubEpisode[]
  /** 非空表示分集没有一次给完，需要继续翻页。 */
  next?: string
}

/** 详情。 */
export interface HghubDetail {
  id: string
  title: string
  type?: string
  cover?: string
  backdrop?: string
  description?: string
  year?: number
  playlists: HghubPlaylist[]
  plugin?: string
  pluginName?: string
}

/** 一条播放地址。 */
export interface HghubStream {
  url: string
  kind?: 'media' | 'page' | 'external'
  format?: 'hls' | 'dash' | 'progressive' | string
  codec?: string
  label?: string
  height?: number
  live?: boolean
  headers?: Record<string, string>
  resolverId?: string
}

/** 解析结果。 */
export interface HghubResolvedSource {
  url: string
  headers?: Record<string, string>
  format?: MediaFormat
  streams: HghubStream[]
}

/** 点播解析请求（与影片 sourceMeta 的字段一致）。 */
export interface HghubPlaybackParams {
  mediaId: string
  episodeId: string
  playlistId?: string
  serverId?: string
}
