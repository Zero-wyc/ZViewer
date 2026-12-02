import { apiFetch } from '@/lib/api'
import { t } from '@/i18n'

// 服务端公共模型库的读写（后端 internal/api/live2d_models.go）
//
// 模型不属于任何房间，任何登录用户上传后全服务端可选
// 因此接口没有 roomId，地址规则也与房间无关（见 resolveModelUrl 的 room 分支）
// 上传限登录用户，删除限本人或管理员，列表对所有登录者开放
// 能否删除由服务端在 deletable 里算好，前端不重复实现归属规则

export interface Live2DLibraryEntry {
  id: string
  label: string
  bytes: number
  createdAt: string
  /** 服务端判定的「我能删这一条」 */
  deletable: boolean
  /**
   * 服务端有没有这个模型的缩略图（取第一张贴图缩到 160px）
   *
   * 没有缩略图是常态（加密贴图、纯 MOC3 模型），每次打开面板打一圈 404 只是噪音
   */
  hasThumb: boolean
}

/** 模型缩略图地址，只在 hasThumb 为真时用 */
export function libraryModelThumbUrl(id: string): string {
  return `/uploads/live2d/${encodeURIComponent(id)}/__thumb.png`
}

export interface Live2DLibraryList {
  models: Live2DLibraryEntry[]
  /** 我能不能往库里上传 */
  canManage: boolean
  /**
   * 加载失败的原因，空串表示成功（清单为空也算成功）
   *
   * 两种情况必须分开：失败时返回空清单，界面看起来就是「一个模型都没有」，用户只能重新上传一遍
   */
  error: string
}

/**
 * 上传配额，与服务端 live2dMaxModelsPerOwner / live2dMaxModelsTotal 是同一组值
 *
 * 这里只用于提示，真正的拒绝在服务端；改一处必须同步另一处
 */
export const LIVE2D_LIBRARY_MAX_PER_OWNER = 8
export const LIVE2D_LIBRARY_MAX_TOTAL = 64

function normalizeEntry(raw: unknown): Live2DLibraryEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const id = typeof item.id === 'string' ? item.id : ''
  if (!id) return null
  return {
    id,
    label: typeof item.label === 'string' && item.label ? item.label : id,
    bytes: typeof item.bytes === 'number' ? item.bytes : 0,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
    deletable: item.deletable === true,
    hasThumb: item.hasThumb === true,
  }
}

/** 读取模型库清单，失败时带上原因，便于界面区分空库与没拉到 */
export async function loadLibraryModels(): Promise<Live2DLibraryList> {
  try {
    const res = await apiFetch('/api/live2d/models')
    if (!res.ok) {
      // 后端拒绝时会说明原因（未登录、权限），比前端猜得准
      const data = (await res.json().catch(() => null)) as {
        message?: unknown
      } | null
      const reason = typeof data?.message === 'string' ? data.message : ''
      return {
        models: [],
        canManage: false,
        error: reason || t('模型库加载失败'),
      }
    }
    const data = (await res.json()) as {
      models?: unknown
      canManage?: unknown
    }
    const models: Live2DLibraryEntry[] = []
    if (Array.isArray(data.models)) {
      for (const raw of data.models) {
        const entry = normalizeEntry(raw)
        if (entry) models.push(entry)
      }
    }
    return { models, canManage: data.canManage === true, error: '' }
  } catch {
    return { models: [], canManage: false, error: t('模型库加载失败') }
  }
}

export interface LibraryModelResult {
  ok: boolean
  message: string
  model?: Live2DLibraryEntry
}

/** 上传模型压缩包，错误文案直接用后端返回的那句 */
export async function uploadLibraryModel(
  file: File
): Promise<LibraryModelResult> {
  const body = new FormData()
  body.append('file', file)
  try {
    const res = await apiFetch('/api/live2d/models', {
      method: 'POST',
      body,
    })
    const data = (await res.json().catch(() => null)) as {
      message?: unknown
      model?: unknown
    } | null
    const message = typeof data?.message === 'string' ? data.message : ''
    if (!res.ok) return { ok: false, message: message || t('上传失败') }
    return {
      ok: true,
      message: message || t('模型已上传'),
      model: normalizeEntry(data?.model) ?? undefined,
    }
  } catch {
    return { ok: false, message: t('上传失败') }
  }
}

/**
 * 从链接导入模型包
 *
 * 前端只做非空判断：能否下载、是不是 zip、引用是否齐全都由服务端判定（含 SSRF 闸门）
 */
export async function importLibraryModel(
  url: string
): Promise<LibraryModelResult> {
  try {
    const res = await apiFetch('/api/live2d/models/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.trim() }),
    })
    const data = (await res.json().catch(() => null)) as {
      message?: unknown
      model?: unknown
    } | null
    const message = typeof data?.message === 'string' ? data.message : ''
    if (!res.ok) return { ok: false, message: message || t('导入失败') }
    return {
      ok: true,
      message: message || t('模型已导入'),
      model: normalizeEntry(data?.model) ?? undefined,
    }
  } catch {
    return { ok: false, message: t('导入失败') }
  }
}

export async function deleteLibraryModel(
  modelId: string
): Promise<LibraryModelResult> {
  try {
    const res = await apiFetch(
      `/api/live2d/models/${encodeURIComponent(modelId)}`,
      { method: 'DELETE' }
    )
    const data = (await res.json().catch(() => null)) as {
      message?: unknown
    } | null
    const message = typeof data?.message === 'string' ? data.message : ''
    if (!res.ok) return { ok: false, message: message || t('删除失败') }
    return { ok: true, message: message || t('模型已删除') }
  } catch {
    return { ok: false, message: t('删除失败') }
  }
}

/** 压缩包上限，与后端 live2dUploadMaxBytes 一致；4096 贴图导出的成品皮压完约 47MB */
export const LIVE2D_UPLOAD_MAX_BYTES = 96 << 20
