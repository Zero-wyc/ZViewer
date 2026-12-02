import { portableMusicCoverUrl } from '../utils/neteaseImage'
/**
 * 添加到队列：房管直接 emit music:queue-upsert，观众走 control-request 申请
 * 载荷 { roomId, item, afterCurrent }，变更后由服务端广播 queue-changed
 * 「已添加」行内态按曲目 key 记 2s
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import { message } from '@/components/ui/message'
import { musicItemKey, useMusicStore } from '../store'
import type { MusicQueueItem, NcmSong } from '../types'
import { t as translate } from '@/i18n'

/** queue-upsert 的 item 载荷（与后端契约一致） */
export interface QueueUpsertItem {
  /** 网易云歌曲 ID（B站 条目为 0） */
  songId: number
  name: string
  artist: string
  album: string
  cover: string
  durationMs: number
  vip: boolean
  /** B站 本地插播条目：bvid 存在时走 B站 音源 */
  biliBvid?: string
  biliCid?: number
}

/** 网易云歌曲 → queue-upsert 载荷 */
export function songToUpsertItem(song: NcmSong): QueueUpsertItem {
  return {
    songId: song.songId,
    name: song.name,
    artist: song.artist,
    album: song.album,
    cover: song.cover,
    durationMs: song.durationMs,
    vip: song.vip,
  }
}

/** 已添加态的 key（与队列条目 key 同构） */
export function upsertItemKey(item: QueueUpsertItem): string {
  if (item.biliBvid) return `bili:${item.biliBvid}:${item.biliCid ?? 0}`
  return `ncm:${item.songId}`
}

/** 网易云歌曲 → 本地播放的队列条目（id=-1、order=0，不入库，仅作 playSong 入参） */
export function songToQueueItem(song: NcmSong, roomId: string): MusicQueueItem {
  return {
    id: -1,
    roomId,
    songId: song.songId,
    name: song.name,
    artist: song.artist,
    album: song.album,
    cover: song.cover,
    durationMs: song.durationMs,
    vip: song.vip,
    order: 0,
    addedBy: '',
  }
}

/** 「已添加」行内态的展示时长（毫秒） */
const ADDED_STATE_MS = 2000

export interface UseQueueAddResult {
  /** 已添加态集合（key: ncm:<songId>） */
  addedKeys: Set<string>
  /**
   * 添加到队列（无权限/未连接时提示并忽略）
   * afterCurrent：插到当前曲目之后；notify：弹提示，重复曲目先确认
   */
  add: (
    item: QueueUpsertItem,
    opts?: { afterCurrent?: boolean; notify?: boolean }
  ) => void
}

export function useQueueAdd(
  socket: Socket | null,
  roomId: string | undefined,
  canManage: boolean
): UseQueueAddResult {
  /** 已添加行内态（key 集合，2s 自动恢复） */
  const [addedKeys, setAddedKeys] = useState<Set<string>>(() => new Set())
  /** 已添加态恢复定时器 */
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())

  useEffect(() => {
    const timers = timersRef.current
    return () => {
      for (const t of timers) clearTimeout(t)
      timers.clear()
    }
  }, [])

  /** 实际入队（emit + 行内「已添加」态 + 可选顶部提示） */
  const doAdd = useCallback(
    (item: QueueUpsertItem, afterCurrent: boolean, notify: boolean) => {
      item = { ...item, cover: portableMusicCoverUrl(item.cover) }
      if (!socket || !roomId) return
      socket.emit(
        'music:queue-upsert',
        { roomId, item, afterCurrent },
        (response: { success?: boolean; message?: string }) => {
          if (response && response.success === false) {
            message.error(response.message || translate('添加歌曲失败'))
          }
        }
      )
      const key = upsertItemKey(item)
      setAddedKeys((prev) => new Set(prev).add(key))
      const timer = setTimeout(() => {
        setAddedKeys((prev) => {
          const next = new Set(prev)
          next.delete(key)
          return next
        })
        timersRef.current.delete(timer)
      }, ADDED_STATE_MS)
      timersRef.current.add(timer)
      if (notify) {
        message.success(
          translate('已添加《{{name}}》到播放队列', { name: item.name })
        )
      }
    },
    [socket, roomId]
  )

  const add = useCallback(
    (
      item: QueueUpsertItem,
      opts?: { afterCurrent?: boolean; notify?: boolean }
    ) => {
      if (!socket || !roomId) {
        message.error(translate('未连接房间'))
        return
      }
      item = { ...item, cover: portableMusicCoverUrl(item.cover) }
      const afterCurrent = opts?.afterCurrent ?? false
      const notify = opts?.notify ?? false
      // 观众走 control-request，由房主决定是否代理入队
      if (!canManage) {
        socket.emit('music:control-request', {
          roomId,
          action: 'addQueue',
          item,
          afterCurrent,
        })
        message.info(translate('已申请添加到播放列表，等待房主确认'))
        return
      }
      // 重复曲目先确认，避免追加两条
      if (
        notify &&
        useMusicStore
          .getState()
          .queue.some((q) => musicItemKey(q) === upsertItemKey(item))
      ) {
        message.confirm(
          translate('《{{name}}》已在播放队列中，仍要添加吗？', {
            name: item.name,
          }),
          [
            {
              label: translate('添加'),
              onClick: () => doAdd(item, afterCurrent, notify),
            },
            { label: translate('取消'), onClick: () => {} },
          ]
        )
        return
      }
      doAdd(item, afterCurrent, notify)
    },
    [canManage, socket, roomId, doAdd]
  )

  return { addedKeys, add }
}
