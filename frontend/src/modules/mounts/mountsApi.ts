// 聚合 webdav、openlist、ftp、emby、jellyfin 的挂载列表，CRUD 由各模块负责
import { getWebDAVMounts } from '@/modules/webdav/webdavApi'
import { getOpenListMounts } from '@/modules/openlist/openlistApi'
import { getFTPMounts } from '@/modules/ftp/ftpApi'
import { getEmbyMounts } from '@/modules/emby/embyApi'
import { getJellyfinMounts } from '@/modules/jellyfin/jellyfinApi'
import type { UnionMount } from './types'
import { t } from '@/i18n'

/** 聚合所有挂载；单个模块失败只记录错误，不影响其余结果 */
export async function fetchAllMounts(): Promise<UnionMount[]> {
  const results = await Promise.allSettled([
    getWebDAVMounts(),
    getOpenListMounts(),
    getFTPMounts(),
    getEmbyMounts(),
    getJellyfinMounts(),
  ])

  const mounts: UnionMount[] = []
  const errors: string[] = []

  results.forEach((result, index) => {
    const type = ['webdav', 'openlist', 'ftp', 'emby', 'jellyfin'][index]
    if (result.status === 'fulfilled') {
      mounts.push(...result.value)
    } else {
      const msg =
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason)
      errors.push(`${type}: ${msg}`)
      console.error(`[mounts] fetch ${type} mounts failed:`, result.reason)
    }
  })

  if (errors.length > 0 && mounts.length === 0) {
    throw new Error(
      t('获取挂载列表失败：{{value}}', { value: errors.join('; ') })
    )
  }

  mounts.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  )
  return mounts
}
