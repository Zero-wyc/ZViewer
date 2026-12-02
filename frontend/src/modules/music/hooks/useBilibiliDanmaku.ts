/**
 * B站 音源弹幕（歌词页/一起听）：按 cid 拉官方弹幕并缓存，250ms 时间轴命令式驱动
 * 弹幕层挂载、样式或层级变更后必须重载并对齐，否则引擎清空已发射集合后不再补发
 */
import { useEffect, useRef } from 'react'
import { fetchBilibiliDanmakuByCid } from '@/modules/danmaku/api'
import type { DanmakuItem } from '@/modules/danmaku/types'
import type { DanmakuLayerHandle } from '@/modules/danmaku/components/DanmakuLayer'
import { useDanmakuStore } from '@/store/danmakuStore'
import { useMusicSettingsStore } from '../store-settings'
import { getPositionSec } from './usePlaybackPosition'

export interface UseBilibiliDanmakuParams {
  /** 当前曲目是否为 B站 音源（含本地插播） */
  isBiliSong: boolean
  /** 当前曲目的 B站 分 P cid（0 = 无） */
  biliCid: number
  /** 弹幕总开关（音乐设置项；false 时本 hook 全部逻辑停摆） */
  enabled: boolean
}

export function useBilibiliDanmaku({
  isBiliSong,
  biliCid,
  enabled,
}: UseBilibiliDanmakuParams) {
  /** 弹幕层级：开启「弹幕压 UI」时置于 UI 之上 */
  const aboveUi = useMusicSettingsStore((s) => s.biliDanmakuAboveUi)
  const danmakuStyle = useDanmakuStore((s) => s.style)
  const active = isBiliSong && enabled

  const layerRef = useRef<DanmakuLayerHandle | null>(null)
  const itemsRef = useRef<DanmakuItem[]>([])
  /** 最近一次同步的播放进度（秒）：弹幕（重）挂载 / 加载完成后 seek 对齐用 */
  const timeRef = useRef(0)

  // 切曲目：清旧轨道并拉新弹幕；未挂载时只更新缓存
  useEffect(() => {
    if (!isBiliSong || !biliCid) return
    let cancelled = false
    itemsRef.current = []
    layerRef.current?.loadDanmakuTrack('default', [])
    layerRef.current?.clear()
    fetchBilibiliDanmakuByCid(biliCid)
      .then((items) => {
        if (cancelled) return
        itemsRef.current = items
        layerRef.current?.loadDanmakuTrack('default', items, 0)
        layerRef.current?.seek(timeRef.current)
      })
      .catch((err) => {
        console.error('[ListenTogether] load danmaku error:', err)
      })
    return () => {
      cancelled = true
    }
  }, [isBiliSong, biliCid])

  // 重挂载或样式、层级变更后必须重载并对齐，否则当前窗口不再补发弹幕
  useEffect(() => {
    if (!active) return
    const items = itemsRef.current
    if (items.length > 0) {
      layerRef.current?.loadDanmakuTrack('default', items, 0)
      layerRef.current?.seek(timeRef.current)
    }
  }, [active, aboveUi, danmakuStyle])

  // 250ms 命令式读取进度，避免高频更新触发重渲染
  useEffect(() => {
    timeRef.current = getPositionSec()
    if (!active) return
    const timer = setInterval(() => {
      const t = getPositionSec()
      timeRef.current = t
      layerRef.current?.syncTime(t)
    }, 250)
    return () => clearInterval(timer)
  }, [active])

  return {
    /** 弹幕层句柄（挂到 <DanmakuLayer ref={...}>） */
    layerRef,
    /** 是否处于「B站 曲目 + 弹幕开启」激活态（弹幕层渲染门控） */
    active,
    /** 层级：开启「弹幕压 UI」时置于 UI 之上 */
    aboveUi,
    /** 当前弹幕样式快照（供弹幕层 props 透传） */
    style: danmakuStyle,
  }
}
