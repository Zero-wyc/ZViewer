// 内置模型清单，运行期从 /live2d/models/index.json 读取，不写死在代码里
// 形状：{ "models": [{ "id": "hiyori", "label": "日和", "thumb": "preview.png" }] }
// 目录约定：/live2d/models/<id>/<id>.model3.json
// thumb 可选，是模型目录内的预览图文件名；内置模型是前端静态资源，服务端不生成缩略图

export interface Live2DModelEntry {
  id: string
  label: string
  /** 预览图地址（由清单 thumb 拼出），缺省时选择器画首字方块 */
  thumb?: string
}

/**
 * 清单 thumb 拼成可用地址
 *
 * 只接受模型目录内的相对文件名：清单由部署方手写，一个 `../` 就能指到别的目录；拒绝时返回 undefined
 */
function builtinThumbUrl(id: string, raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const name = raw.trim()
  if (!name || name.length > 128) return undefined
  // 只认模型目录内的文件名，反斜杠不必单独拦，拼出来的是 URL
  if (name.startsWith('/') || name.includes('/') || name.includes('..')) {
    return undefined
  }
  return `/live2d/models/${encodeURIComponent(id)}/${encodeURIComponent(name)}`
}

const MANIFEST_URL = '/live2d/models/index.json'

let cache: Live2DModelEntry[] | null = null
let pending: Promise<Live2DModelEntry[]> | null = null

export function isBuiltinModelId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,32}$/.test(id)
}

/** 读取内置模型清单，读不到返回空数组，房间照常可用 */
export function loadBuiltinModels(): Promise<Live2DModelEntry[]> {
  if (cache) return Promise.resolve(cache)
  if (pending) return pending
  pending = fetch(MANIFEST_URL, { cache: 'force-cache' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: unknown) => {
      const list = (data as { models?: unknown })?.models
      const out: Live2DModelEntry[] = []
      if (Array.isArray(list)) {
        for (const item of list) {
          const id = (item as { id?: unknown })?.id
          if (typeof id !== 'string' || !isBuiltinModelId(id)) continue
          const label = (item as { label?: unknown })?.label
          const thumb = builtinThumbUrl(
            id,
            (item as { thumb?: unknown })?.thumb
          )
          out.push({
            id,
            label: typeof label === 'string' && label ? label : id,
            thumb,
          })
        }
      }
      cache = out
      return out
    })
    .catch(() => {
      cache = []
      return cache as Live2DModelEntry[]
    })
    .finally(() => {
      pending = null
    })
  return pending
}

/** 清掉缓存，供测试与热更新使用 */
export function resetBuiltinModelsCache(): void {
  cache = null
  pending = null
}
