/** 共享模块的状态提示文案 */
import { t } from '@/i18n'
import type { ViewerSessionState } from '../core/view-state'

/** 浏览器未照办的编码参数提示；码率由拥塞控制决定，不下发 maxBitrate */
export function parameterOverrideText(keys: string[] | null): string | null {
  if (!keys || keys.length === 0) return null
  const names = keys.map(parameterLabel)
  return t('浏览器调整了{{names}}，实际发送可能低于设定', {
    names: names.join('、'),
  })
}

/** 单个参数的中文名。未知键原样展示，便于排查新出现的字段。 */
function parameterLabel(key: string): string {
  switch (key) {
    case 'maxFramerate':
      return t('帧率')
    case 'scaleResolutionDownBy':
      return t('分辨率缩放')
    case 'degradationPreference':
      return t('降级偏好')
    case 'scalabilityMode':
      return t('分层模式')
    default:
      return key
  }
}

/** 观众画面状态提示，仅在无画面时显示 */
export function viewerStatusText(state: ViewerSessionState): string {
  // 错误优先于「等待房主」，否则共享前的错误会被盖住
  if (state.exhausted) return state.error || t('连接已断开，请点击刷新重试')
  if (state.recovering) return t('正在重新连接...')
  if (state.error) return state.error
  if (!state.sharing) return t('等待房主开始共享')
  if (state.paused) return t('房主已暂停共享')
  return t('正在接收画面...')
}
