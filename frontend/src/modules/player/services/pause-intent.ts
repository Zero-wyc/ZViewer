/**
 * 用户暂停意图，按 video 元素记录（WeakMap 不阻止回收）
 * MKV 走 playsvideo 管线时 attach 需 5-10 秒，期间的暂停不能被 attach 后的自动起播覆盖
 * 由 UI 暂停/播放动作维护，异步补 play 前用 wasUserPaused 检查
 */
const marks = new WeakMap<HTMLVideoElement, boolean>()

/** 记录用户主动暂停 */
export function markUserPaused(video: HTMLVideoElement): void {
  marks.set(video, true)
}

/** 记录用户主动恢复播放，清除暂停意图 */
export function clearUserPaused(video: HTMLVideoElement): void {
  marks.set(video, false)
}

/** 该视频是否被用户暂停且尚未恢复 */
export function wasUserPaused(video: HTMLVideoElement): boolean {
  return marks.get(video) === true
}
