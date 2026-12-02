/**
 * 给单个模型的 renderLive2D 套一层 try/catch
 *
 * pixi Ticker 把排下一帧放在监听器之后，一次渲染异常就断掉整条 rAF 链，画面定格且拖拽失效
 * 单只模型画挂了只丢一帧，错误仍经 onError 上报
 */
const GUARD_FLAG = '__zviewerRenderGuarded'

export interface GuardableModel {
  renderLive2D?: (renderer: unknown) => void
}

export function guardModelRender(
  model: GuardableModel,
  onError: (error: unknown) => void
): void {
  const original = model.renderLive2D
  if (typeof original !== 'function') return
  // 已包过就不再包，重复套壳会让同一异常上报多次
  if ((original as unknown as Record<string, unknown>)[GUARD_FLAG]) return
  const guarded = function (this: unknown, renderer: unknown): void {
    try {
      original.call(model, renderer)
    } catch (error) {
      onError(error)
    }
  }
  ;(guarded as unknown as Record<string, unknown>)[GUARD_FLAG] = true
  model.renderLive2D = guarded
}
