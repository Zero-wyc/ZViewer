import { useCallback, useEffect, useRef, useState } from 'react'
import { useDanmakuStore } from '@/store/danmakuStore'
import { useRoomStore } from '@/store/roomStore'
import type { DanmakuLayerHandle } from '@/modules/danmaku/components/DanmakuLayer'
import { fetchBilibiliDanmakuByCid } from '@/modules/danmaku/api'
import type { DanmakuItem } from '@/modules/danmaku/types'
import {
  clearAutoAnichDanmaku,
  syncAutoAnichDanmaku,
} from '@/modules/anich/autoDanmaku'
import type { AnichEpisode } from '@/modules/anich/types'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'
import { message } from '@/components/ui/message'
import type { Socket } from 'socket.io-client'
import { t } from '@/i18n'

/** 本端弹幕发送后 10s 内的同文广播视为自己回显，超时按别人的处理 */
const SELF_ECHO_TTL_MS = 10_000

/**
 * 弹幕桥接：B站 官方弹幕加载、轨道同步、实时收发。
 * 服务端广播含发送者本人，本地已预上屏的那条由 consumeSelfEcho 拦掉
 */
export function useDanmakuBridge({
  socket,
  roomId,
  videoRef,
  cid,
  sourceType,
  isHost,
}: {
  socket: Socket | null
  roomId: string
  videoRef: React.RefObject<HTMLVideoElement | null>
  /** 当前 B站 视频 cid（非 B站 源为空） */
  cid: number | null | undefined
  /** 当前影片源类型（仅 'bilibili' 加载官方弹幕） */
  sourceType: string
  /** 仅房主自动挂 AniCh 弹幕轨道，观众靠房间轨道同步 */
  isHost: boolean
}) {
  const danmakuLayerRef = useRef<DanmakuLayerHandle | null>(null)
  const danmakuItemsRef = useRef<DanmakuItem[]>([])
  // 待回显弹幕（按发送顺序）
  const pendingSelfEchoRef = useRef<{ text: string; at: number }[]>([])
  const loadedTracksRef = useRef<Set<string>>(new Set())
  const [danmakuEnabled, setDanmakuEnabled] = useState(true)

  const tracks = useDanmakuStore((state) => state.tracks)
  const tracksRef = useRef(tracks)
  useEffect(() => {
    tracksRef.current = tracks
  }, [tracks])
  const style = useDanmakuStore((state) => state.style)
  const blockKeywords = useDanmakuStore((state) => state.blockKeywords)
  const setDefaultTrack = useDanmakuStore((state) => state.setDefaultTrack)
  const setStyle = useDanmakuStore((state) => state.setStyle)
  const setFilters = useDanmakuStore((state) => state.setFilters)
  const setAdvancedStyle = useDanmakuStore((state) => state.setAdvancedStyle)
  const resetStyle = useDanmakuStore((state) => state.resetStyle)
  const addRealtime = useDanmakuStore((state) => state.addRealtime)

  // cid 变化时重载官方弹幕
  useEffect(() => {
    if (!cid || sourceType !== 'bilibili') {
      danmakuItemsRef.current = []
      setDefaultTrack([])
      danmakuLayerRef.current?.loadDanmakuTrack('default', [])
      danmakuLayerRef.current?.clear()
      return
    }
    // 切视频时立即清空旧弹幕，避免异步加载期间被重新发射
    danmakuLayerRef.current?.loadDanmakuTrack('default', [])
    danmakuLayerRef.current?.clear()
    fetchBilibiliDanmakuByCid(cid)
      .then((items) => {
        danmakuItemsRef.current = items
        setDefaultTrack(items)
        danmakuLayerRef.current?.loadDanmakuTrack('default', items, 0)
        danmakuLayerRef.current?.seek(videoRef.current?.currentTime ?? 0)
      })
      .catch((err) => {
        console.error('[WatchTogether] load danmaku error:', err)
      })
  }, [cid, sourceType, setDefaultTrack, videoRef])

  // AniCh 源：仅房主为当前播放的分集自动挂弹幕轨道，观众靠房间轨道同步。
  // 服务端弹幕 + 第三方兜底由后端 /api/stream/danmaku/fetch 的 anich 源完成
  const currentAnichEpisode = useRoomStore((state) => {
    const movie = state.movies.find((mv) => mv.id === state.currentMovieId)
    if (!movie || movie.sourceType !== 'anich') return null
    const meta = movie.sourceMeta
    if (!meta || !('kind' in meta) || meta.kind !== 'anich') return null
    return meta.episode as AnichEpisode
  })
  const currentAnichTitle = useRoomStore((state) => {
    const movie = state.movies.find((mv) => mv.id === state.currentMovieId)
    if (!movie || movie.sourceType !== 'anich') return ''
    const meta = movie.sourceMeta
    if (!meta || !('kind' in meta) || meta.kind !== 'anich') return ''
    return meta.originalTitle || movie.title || ''
  })

  useEffect(() => {
    if (!isHost) return
    if (currentAnichEpisode) {
      void syncAutoAnichDanmaku(currentAnichEpisode, currentAnichTitle).catch(
        (err) => {
          console.warn('[WatchTogether] auto AniCh danmaku failed:', err)
        }
      )
      return
    }
    // AniCh 分集预览播放时 currentMovieId 为空但 sourceType 仍是 anich：
    // 轨道由选择分集处直接挂上，这里不要清理
    if (sourceType === 'anich') return
    void clearAutoAnichDanmaku()
  }, [isHost, currentAnichEpisode, currentAnichTitle, sourceType])

  // 开关重开时重载当前时间轴并 seek
  useEffect(() => {
    if (!danmakuEnabled) return
    const items = danmakuItemsRef.current
    if (items.length > 0) {
      danmakuLayerRef.current?.loadDanmakuTrack('default', items, 0)
      danmakuLayerRef.current?.seek(videoRef.current?.currentTime ?? 0)
    }
  }, [danmakuEnabled, videoRef])

  // 同步 store 轨道变化到弹幕引擎
  useEffect(() => {
    const layer = danmakuLayerRef.current
    if (!layer) return
    const current = new Set<string>()
    tracks.forEach((track) => {
      if (track.hidden) {
        return
      }
      layer.loadDanmakuTrack(track.trackId, track.items, track.offset)
      current.add(track.trackId)
    })
    loadedTracksRef.current.forEach((id) => {
      if (!current.has(id)) {
        layer.removeDanmakuTrack(id)
      }
    })
    loadedTracksRef.current = current
  }, [tracks])

  // 屏蔽/删除后先应用最新轨道，再清屏并按当前时间补发
  const refreshSignal = useDanmakuStore((state) => state.refreshSignal)
  useEffect(() => {
    const layer = danmakuLayerRef.current
    if (!layer) return
    // 用 ref 读最新 tracks，确保清屏前已应用删除
    tracksRef.current.forEach((track) => {
      if (track.hidden) return
      layer.loadDanmakuTrack(track.trackId, track.items, track.offset)
    })
    const current = videoRef.current?.currentTime ?? 0
    layer.clear()
    layer.seek(current)
    // 按当前时间补发，不等下一次 timeupdate
    layer.syncTime(current)
  }, [refreshSignal, videoRef, tracksRef])

  /**
   * 判断广播是否本端回显：服务端生成弹幕 id 无法预知，按内容 + 时间窗匹配。
   * 命中即消费，避免本地预上屏 + 回显导致同一条飘两次；连发同文按先后各消费一次
   */
  const consumeSelfEcho = useCallback((text: string): boolean => {
    const now = Date.now()
    const pending = pendingSelfEchoRef.current
    // 过期项清掉，不能压住别人的同文弹幕
    while (pending.length > 0 && now - pending[0].at > SELF_ECHO_TTL_MS) {
      pending.shift()
    }
    const index = pending.findIndex((entry) => entry.text === text)
    if (index < 0) return false
    pending.splice(index, 1)
    return true
  }, [])

  // 接收 danmaku 事件并上屏
  useEffect(() => {
    if (!socket) return
    const handleDanmaku = (payload: {
      id?: string
      text: string
      sender?: string
    }) => {
      if (!payload?.text) return
      // 自己那条已预上屏，回显不再上屏
      if (consumeSelfEcho(payload.text)) return
      danmakuLayerRef.current?.sendDanmaku(payload.text, {
        sender: payload.sender,
      })
      addRealtime({
        id:
          payload.id ??
          `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        content: payload.text,
        sender: payload.sender,
        time: videoRef.current?.currentTime ?? 0,
      })
    }
    socket.on('danmaku', handleDanmaku)
    return () => {
      socket.off('danmaku', handleDanmaku)
    }
  }, [socket, addRealtime, videoRef, consumeSelfEcho])

  const handleToggleDanmaku = useCallback(() => {
    setDanmakuEnabled((prev) => !prev)
  }, [])

  // 点击弹幕复制文本时去掉发送者前缀
  const copy = useCopyToClipboard()
  const handleDanmakuClick = useCallback(
    (text: string) => {
      // 以 "xxx: " 开头时取冒号后内容
      const colonIdx = text.indexOf(': ')
      const content =
        colonIdx >= 0 && colonIdx < 30 ? text.slice(colonIdx + 2) : text
      const textToCopy = content.trim() || text.trim()
      if (!textToCopy) return

      void copy(textToCopy, {
        successMessage: t('已复制弹幕内容'),
        errorMessage: t('复制失败'),
      })
    },
    [copy]
  )

  const handleSendDanmaku = useCallback(
    (text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return

      const item: DanmakuItem = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        content: trimmed,
        time: videoRef.current?.currentTime ?? 0,
        mode: 1,
        color: 16777215,
        size: 25,
      }

      // 本地立即上屏
      danmakuLayerRef.current?.sendDanmaku(trimmed, { sender: t('我') })
      addRealtime({ ...item, self: true, sender: t('我') })

      if (!socket) return
      // 登记待回显，由 consumeSelfEcho 拦下广播
      pendingSelfEchoRef.current.push({ text: trimmed, at: Date.now() })
      socket.emit(
        'send-comment',
        { roomId, content: trimmed, isDanmaku: true },
        (response: { success: boolean; message?: string }) => {
          if (!response.success) {
            message.error(response.message ?? t('弹幕发送失败'))
          }
        }
      )
      // 广播弹幕；发送者自己也会收到，但会被拦下
      socket.emit('send-danmaku', {
        roomId,
        content: trimmed,
        videoTime: videoRef.current?.currentTime ?? 0,
      })
    },
    [socket, roomId, videoRef, addRealtime]
  )

  return {
    /** 弹幕图层 ref（挂载 DanmakuLayer 用） */
    danmakuLayerRef,
    danmakuEnabled,
    blockKeywords,
    style,
    setStyle,
    setFilters,
    setAdvancedStyle,
    resetStyle,
    handleToggleDanmaku,
    handleDanmakuClick,
    handleSendDanmaku,
  }
}
