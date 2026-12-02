import { useEffect, useRef } from 'react'
import type { Live2DModelKind, Live2DPeer } from '../types'
import { legacyDragKey, loadDragPref } from '../core/drag-prefs'
import { setLocalDrag } from '../core/scene'

// 进房或有人加入时，把本机为每个角色记的位置套回场景
//
// 位置是本机偏好不同步，只读 localStorage 写场景。触发点是名册里出现该人，
// 不用固定延时。每人只应用一次，键为 sid|名字：重连换了 sid 会重套，同一个人
// 换模型则不搬。场景整份重建时 restoreSmooth 会恢复偏移，无需重套

export interface UseDragPrefsOptions {
  /** 当前名册 */
  peers: Live2DPeer[]
  /** 本机 socket id，空表示未连接 */
  sid: string
  /** 本人生效模型的来源与 id，用于迁移旧版按模型记的位置 */
  kind: Live2DModelKind
  modelId: string
}

export function useDragPrefs({
  peers,
  sid,
  kind,
  modelId,
}: UseDragPrefsOptions): void {
  // 已处理过的 sid|名字；用 ref 避免多余重渲染
  const doneRef = useRef(new Set<string>())

  useEffect(() => {
    if (!sid) return
    for (const peer of peers) {
      if (!peer.sid) continue
      const key = `${peer.sid}|${peer.name}`
      if (doneRef.current.has(key)) continue
      const legacy = peer.sid === sid ? legacyDragKey(kind, modelId) : ''
      const pref = loadDragPref(peer.name, peer.sid, legacy)
      if (pref) {
        // 目标与当前位置一起写，避免平滑过渡像飘
        setLocalDrag(peer.sid, pref.x, pref.y)
        doneRef.current.add(key)
        continue
      }
      // legacy 为空说明本人还没选模型，留到下一轮再查旧记录，
      // 不能把「没查过」记成「查过了」
      if (legacy || peer.sid !== sid) doneRef.current.add(key)
    }
  }, [peers, sid, kind, modelId])
}
