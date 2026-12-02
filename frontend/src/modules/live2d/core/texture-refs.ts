// 贴图引用计数
//
// Pixi 按绝对 URL 缓存 Assets.load 的 promise，同 URL 的模型共用同一份 Texture 与 GPU 纹理
// model.destroy({ texture: true }) 会连 Texture 和 source 一起销毁，一人换模型另一人当场变白
// 这里只做计数与判定，具体释放留给调用方，不依赖 pixi 以便单测

/** 只需要 destroyed 字段，pixi 的 Texture 与任何贴图对象都满足 */
export interface RefCountedTexture {
  destroyed: boolean
}

/** 登记一次使用，已销毁的贴图跳过 */
export function retainTextureRefs<T extends RefCountedTexture>(
  refs: Map<T, number>,
  textures: readonly T[]
): void {
  for (const texture of textures) {
    if (!texture || texture.destroyed) continue
    refs.set(texture, (refs.get(texture) ?? 0) + 1)
  }
}

/**
 * 撤销一次使用，返回真正该释放的贴图
 *
 * registered 为 false 表示这份模型从未登记（加载超时后迟到的那份），贴图所有权可能在别人手里，只在计数为 0 时释放
 */
export function releaseTextureRefs<T extends RefCountedTexture>(
  refs: Map<T, number>,
  textures: readonly T[],
  registered: boolean
): T[] {
  const free: T[] = []
  for (const texture of textures) {
    if (!texture || texture.destroyed) continue
    const count = refs.get(texture) ?? 0
    if (registered) {
      if (count > 1) {
        refs.set(texture, count - 1)
        continue
      }
      refs.delete(texture)
      free.push(texture)
      continue
    }
    if (count === 0) free.push(texture)
  }
  return free
}
