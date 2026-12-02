/**
 * Jellyfin API，路由前缀 /api/jellyfin
 * 接口与 Emby 一致，CRUD、browse、search、resolve、proxy 都由 embyLikeApi 工厂生成
 */
import type {
  JellyfinMount,
  JellyfinMountFormPayload,
  JellyfinTestResult,
  JellyfinDirectoryEntry,
  JellyfinResolvedSource,
} from './types'
import { createEmbyLikeApi } from '../emby/embyLikeApi'

const api = createEmbyLikeApi<
  JellyfinMount,
  JellyfinMountFormPayload,
  JellyfinTestResult,
  JellyfinDirectoryEntry,
  JellyfinResolvedSource
>('jellyfin', 'Jellyfin')

export const getJellyfinMounts = api.getMounts
export const createJellyfinMount = api.createMount
export const updateJellyfinMount = api.updateMount
export const deleteJellyfinMount = api.deleteMount
export const testJellyfinMount = api.testMount
export const browseJellyfinMount = api.browseMount
export const searchJellyfinMount = api.searchMount
export const resolveJellyfin = api.resolve
export const buildJellyfinProxyUrl = api.buildProxyUrl
