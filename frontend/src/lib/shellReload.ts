import { desktopShellOrigin } from '@/modules/piik-share/desktop-video'

/**
 * 桌面壳顶栏的「刷新网页端」。
 *
 * 壳无法读取跨域 iframe 的当前地址：把 src 重设成 embed 地址会把路由打回首页，
 * 正在房间里的人刷一次就掉出来了。所以由壳发一条消息，页面自己 location.reload()，
 * 地址、路由原样重来。收到后先回 ack，壳据此判断要不要退回「换 src」的兜底。
 */
export function installShellReload(): void {
  const origin = desktopShellOrigin()
  if (!origin) return
  window.addEventListener('message', (event) => {
    if (event.origin !== origin) return
    const data = event.data
    if (!data || typeof data !== 'object' || data.type !== 'zv-shell-reload') return
    try {
      ;(event.source as WindowProxy | null)?.postMessage(
        { type: 'zv-shell-reload-ack' },
        origin
      )
    } catch {
      // 回执失败不影响重载
    }
    // 让回执先出队，再重载：同一帧里 reload 可能把消息一起丢掉。
    window.setTimeout(() => window.location.reload(), 30)
  })
}
