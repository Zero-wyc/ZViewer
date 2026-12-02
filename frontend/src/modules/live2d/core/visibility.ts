import type { Live2DModelKind } from '../types'

// 「我要不要显示角色」的口径：只保留删除角色这一种意图
//
// 删除后不显示，也没有显示回来的动作，想再要有角色就从模型列表重选，选中即恢复
// 状态因此可穷举：有角色 / 没有角色，不存在临时隐藏与统一角色互相角力的中间态

/** 当前实际应绘制、应声明的模型 */
export interface EffectiveLive2DModel {
  kind: Live2DModelKind
  /** 空串表示此刻不显示角色（已删除，或还没选过模型） */
  modelId: string
  /** 房主已统一角色，模型由房间决定，本机选择不生效 */
  unified: boolean
  /**
   * 我已删除自己的角色
   *
   * 统一角色期间恒为 false：房间统一时模型由房主决定，删除偏好让位，但标记本身保留，房主关掉统一后仍是「没有角色」
   */
  removed: boolean
}

export interface EffectiveLive2DInput {
  unified: boolean
  unifiedKind?: Live2DModelKind
  unifiedId?: string
  myKind: Live2DModelKind
  myModelId: string
  /** 我已删除自己的角色（本机偏好，不分房间，重启仍在） */
  removed: boolean
}

/**
 * 解算当前使用的模型
 *
 * 优先级：统一角色 > 个人删除 > 个人选择，房主统一时个人偏好让位
 */
export function resolveEffectiveModel(
  input: EffectiveLive2DInput
): EffectiveLive2DModel {
  if (input.unified && input.unifiedId) {
    return {
      kind: input.unifiedKind ?? 'builtin',
      modelId: input.unifiedId,
      unified: true,
      removed: false,
    }
  }

  return {
    kind: input.myKind,
    modelId: input.removed ? '' : input.myModelId,
    unified: false,
    removed: input.removed,
  }
}

/**
 * 挑出本端真正要画的成员
 *
 * 名册可达 12 人，同屏只画 6 个，自己落在第 N 名之后时替换最后一个，总数不变
 * 同屏集合因此可能各端不同，但比看不见自己轻
 * 按 sid 去重：重连窗口里同一人会有两条记录，重复会让 DOM 标签也画两份
 */
export function pickVisiblePeers<T>(
  peers: readonly T[],
  localSid: string,
  max: number,
  sidOf: (item: T) => string
): T[] {
  if (max <= 0) return []
  const unique = dedupeBySid(peers, sidOf)
  if (unique.length <= max) return unique
  const list = unique.slice(0, max)
  if (!localSid) return list
  const myIndex = unique.findIndex((p) => sidOf(p) === localSid)
  // 已在裁剪范围内，或不在名册里（角色已删除），不用动
  if (myIndex < 0 || myIndex < max) return list
  list[max - 1] = unique[myIndex]
  return list
}

/** 同一 sid 只留第一条，名册已按 ord 排序 */
function dedupeBySid<T>(peers: readonly T[], sidOf: (item: T) => string): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const peer of peers) {
    const sid = sidOf(peer)
    if (!sid || seen.has(sid)) continue
    seen.add(sid)
    out.push(peer)
  }
  return out
}
