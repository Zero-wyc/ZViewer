/** OBS WHIP 推流的 API 层：只负责获取对接配置 */

import { apiFetch } from '@/lib/api'
import { t } from '@/i18n'

/**
 * 读取 OBS WHIP 推流配置
 *
 * 后端返回的资源地址已包含许可（/whip/<permit>），令牌填进 OBS 的 Bearer Token；
 * 媒体由内嵌 SFU 直接接收，前端不再需要拉流地址或 FLV 票据。
 */
export async function getPublishConfiguration(
  roomId: string,
  signal?: AbortSignal
): Promise<{ server: string; token: string; key: string }> {
  const response = await apiFetch(
    `/api/stream-push/obs-config/${encodeURIComponent(roomId)}`,
    { signal }
  )
  const data = (await response.json()) as {
    message?: string
    server?: string
    token?: string
    key?: string
  }
  if (!response.ok || !data.server || !data.token)
    throw new Error(data.message || t('获取发布配置失败'))
  return { server: data.server, token: data.token, key: data.key ?? '' }
}
