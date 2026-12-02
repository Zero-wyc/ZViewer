import type { Live2DPeer } from '../types'
import { t } from '@/i18n'

// 模型地址的校验与解析，规则与后端 validateLive2DModelURL 一致
// 前端先拦一遍给即时提示，信任边界在服务端

const MAX_URL_LEN = 512

/** 返回 null 表示合法，否则返回可直接展示的原因 */
export function validateModelUrl(raw: string): string | null {
  const url = raw.trim()
  if (!url) return t('请填写模型地址')
  if (url.length > MAX_URL_LEN) return t('地址过长')
  if (url.startsWith('//')) return t('不支持协议相对地址')
  if (url.startsWith('/')) {
    return /\.json$/i.test(url) ? null : t('地址必须指向 model3.json')
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return t('地址格式无效')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return t('仅支持 http/https 地址')
  }
  if (!/\.json$/i.test(parsed.pathname)) return t('地址必须指向 model3.json')
  return null
}

/**
 * peer 解析成引擎可加载的 model3.json 地址
 *
 * builtin 为仓库内静态资源；url 为房主填的第三方地址，可能被 CORS 拦，加载失败由调用方降级
 * room 为服务端公共模型库，入口统一命名 model.model3.json，地址只与 modelId 有关、不带房间号，kind 沿用协议旧值
 */
export function resolveModelUrl(
  peer: Pick<Live2DPeer, 'kind' | 'modelId'>
): string {
  switch (peer.kind) {
    case 'url':
      return peer.modelId
    case 'room':
      return `/uploads/live2d/${encodeURIComponent(peer.modelId)}/model.model3.json`
    default:
      return `/live2d/models/${encodeURIComponent(peer.modelId)}/${encodeURIComponent(peer.modelId)}.model3.json`
  }
}
