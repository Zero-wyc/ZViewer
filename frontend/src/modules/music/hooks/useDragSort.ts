import { useCallback, useRef, useState } from 'react'
import type { DragEvent } from 'react'

/**
 * 通用拖拽排序（HTML5 DnD）
 * 指示线画在目标前缘；向后拖动时目标左移一位，落位下标需减一
 */
export function useDragSort(onMove: (from: number, to: number) => void) {
  const fromIndexRef = useRef<number | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)

  const handleDragStart = useCallback(
    (index: number, id: string, e: DragEvent) => {
      fromIndexRef.current = index
      setDraggingId(id)
      e.dataTransfer.effectAllowed = 'move'
      // Firefox 需要 setData 才会启动拖拽
      e.dataTransfer.setData('text/plain', id)
    },
    []
  )

  const handleDragOver = useCallback(
    (index: number, id: string, e: DragEvent) => {
      if (fromIndexRef.current === null || fromIndexRef.current === index)
        return
      // 允许 drop
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      setDropTargetId((prev) => (prev === id ? prev : id))
    },
    []
  )

  const handleDrop = useCallback(
    (index: number, e: DragEvent) => {
      e.preventDefault()
      const from = fromIndexRef.current
      if (from !== null && from !== index) {
        onMove(from, from < index ? index - 1 : index)
      }
      fromIndexRef.current = null
      setDraggingId(null)
      setDropTargetId(null)
    },
    [onMove]
  )

  const handleDragEnd = useCallback(() => {
    fromIndexRef.current = null
    setDraggingId(null)
    setDropTargetId(null)
  }, [])

  return {
    draggingId,
    dropTargetId,
    handleDragStart,
    handleDragOver,
    handleDrop,
    handleDragEnd,
  }
}
