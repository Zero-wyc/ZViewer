/** OpenList API：兼容 WebDAV，用 createMountApi 工厂生成实例，只传 basePath/label/module */
import { createMountApi } from '@/modules/webdav/webdavApi'
import type {
  OpenListMount,
  OpenListMountFormPayload,
  OpenListConnectionParams,
  OpenListDirectoryEntry,
  OpenListResolvedSource,
} from './types'

const openlistApi = createMountApi<
  OpenListMount,
  OpenListMountFormPayload,
  OpenListConnectionParams,
  OpenListDirectoryEntry,
  OpenListResolvedSource
>({
  basePath: '/api/openlist',
  label: 'OpenList',
  module: 'openlist',
})

export const getOpenListMounts = openlistApi.getMounts
export const createOpenListMount = openlistApi.createMount
export const updateOpenListMount = openlistApi.updateMount
export const deleteOpenListMount = openlistApi.deleteMount
export const testOpenListMount = openlistApi.testMount
export const browseOpenListMount = openlistApi.browseMount
export const resolveOpenList = openlistApi.resolveMount
export const buildOpenListProxyUrl = openlistApi.buildProxyUrl
export const fetchOpenListDirectUrl = openlistApi.fetchDirectUrl
