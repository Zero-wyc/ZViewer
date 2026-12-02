import { message } from '@/components/ui/message'
import type { ResolvedSource } from '@/modules/movie-source/resolveSource'
import { CliConnectionError, CliPrecheckError, CliResolveError } from './cliApi'
import { t } from '@/i18n'

export interface BilibiliCliFallbackParams {
  /** CLI 解析调用；传 undefined 表示本次直接走服务器端 */
  viaCli?: () => Promise<ResolvedSource>
  /** 服务器端（后端）解析调用 */
  viaServer: () => Promise<ResolvedSource>
  /** CLI 解析中的进度文案 */
  cliProgress: string
  /** 服务器回退时的进度文案 */
  serverProgress: string
  /** 进度上报（通常为 setResolveProgress） */
  setProgress: (message: string) => void
  /** 日志前缀，默认 [MoviePushPanel] */
  logTag?: string
}

export interface BilibiliCliFallbackResult {
  resolved: ResolvedSource
  /** 结果是否来自 CLI（调用方据此维护 resolvedViaCliRef，决定添加影片时是否强制走 CLI） */
  viaCli: boolean
}

/** CLI 优先 → 失败回退服务器端：连接失败只记日志，解析失败提示后回退，不中断操作 */
export async function resolveBilibiliWithCliFallback({
  viaCli,
  viaServer,
  cliProgress,
  serverProgress,
  setProgress,
  logTag = '[MoviePushPanel]',
}: BilibiliCliFallbackParams): Promise<BilibiliCliFallbackResult> {
  let resolved: ResolvedSource | undefined
  let viaCliUsed = false

  if (viaCli) {
    try {
      setProgress(cliProgress)
      resolved = await viaCli()
      viaCliUsed = true
    } catch (cliErr) {
      if (cliErr instanceof CliConnectionError) {
        console.warn(`${logTag} CLI 代理连接失败，回退到服务器端解析`)
      } else if (cliErr instanceof CliPrecheckError) {
        // 前置查询失败（如拿不到分 P cid）与 CLI 是否可用无关，静默回退即可
        console.warn(`${logTag} ${cliErr.message}`)
      } else if (cliErr instanceof CliResolveError) {
        message.warning(
          t('{{message}}，已回退到服务器端解析', { message: cliErr.message })
        )
      }
    }
  }

  if (!resolved) {
    setProgress(serverProgress)
    resolved = await viaServer()
  }

  return { resolved, viaCli: viaCliUsed }
}
