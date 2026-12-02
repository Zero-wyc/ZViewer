/**
 * 浮层挂载宿主：原生全屏只渲染 fullscreenElement 子树，浮层需挂到全屏元素上。
 * documentElement 全屏或全屏元素不能承载子节点（video/img/canvas 等）时退回 body
 */
import { useSyncExternalStore } from 'react'
import { getFullscreenElement } from './fullscreen-utils'

/** 不能承载子节点的媒体元素：即使被全屏，浮层也必须留在 body 上 */
const MEDIA_TAG_NAMES = new Set(['VIDEO', 'AUDIO', 'IMG', 'CANVAS', 'IFRAME'])

function currentDocument(): Document | null {
  return typeof document === 'undefined' ? null : document
}

/** 当前浮层宿主，无全屏时为 body */
export function resolvePortalHost(): HTMLElement | null {
  const doc = currentDocument()
  if (!doc) return null
  const fullscreenElement = getFullscreenElement() as HTMLElement | null
  if (!fullscreenElement) return doc.body
  if (fullscreenElement === doc.documentElement) return doc.body
  if (MEDIA_TAG_NAMES.has(fullscreenElement.tagName)) return doc.body
  return fullscreenElement
}

function subscribe(onChange: () => void): () => void {
  const doc = currentDocument()
  if (!doc) return () => {}
  // Safari < 16.4 只派发前缀事件，两个都听，重复由 useSyncExternalStore 去重
  doc.addEventListener('fullscreenchange', onChange)
  doc.addEventListener('webkitfullscreenchange', onChange)
  return () => {
    doc.removeEventListener('fullscreenchange', onChange)
    doc.removeEventListener('webkitfullscreenchange', onChange)
  }
}

function getServerSnapshot(): HTMLElement | null {
  return currentDocument()?.body ?? null
}

/** 全屏变化时返回新宿主；null 表示无 document */
export function usePortalHost(): HTMLElement | null {
  return useSyncExternalStore(subscribe, resolvePortalHost, getServerSnapshot)
}
