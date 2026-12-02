/**
 * 歌词轨道：切歌重置、网易云歌词/B站 AI 字幕、反闪烁揭示
 * 切歌在 render 期派生重置，歌词请求在 effect 中异步进行
 */
import { useEffect, useState } from 'react'
import { apiGet } from '../musicApi'
import type { NcmLyricResponse } from '../types'
import { mergeLyrics, type LyricLine } from '../utils/lrc'

/** 歌词缺失态：none = 无歌词（Lyric-Area 占位），pure = 纯音乐（单行占位） */
export type LyricEmptyMode = 'none' | 'pure' | null

export interface UseLyricTrackOptions {
  /** 网易云曲目 ID（B站 曲目为 null/undefined） */
  songId: number | undefined
  /** 当前曲目 key（`ncm:<id>` / `bili:<bvid>:<cid>`） */
  currentKey: string | null | undefined
  /** B站 视频 BV 号（B站 曲目走 AI 字幕链路） */
  biliBvid?: string | null
  /** B站 分 P cid */
  biliCid?: number
  /** B站 视频时长（毫秒）：AI 字幕带内校验用 */
  biliDurationMs?: number
  /** 切歌连带重置回调（render 期调用，仅可改本组件 state） */
  onSongSwitch?: () => void
}

export function useLyricTrack({
  songId,
  currentKey,
  biliBvid,
  biliCid,
  biliDurationMs,
  onSongSwitch,
}: UseLyricTrackOptions) {
  const [lyricLines, setLyricLines] = useState<LyricLine[]>([])
  const [emptyMode, setEmptyMode] = useState<LyricEmptyMode>(null)
  const [lyricRevealed, setLyricRevealed] = useState(false)
  const [songSwitching, setSongSwitching] = useState(false)

  // 切歌在 render 期同步重置，避免 effect 内 setState
  const [prevSongId, setPrevSongId] = useState<number | null | undefined>(
    songId
  )
  if (prevSongId !== songId) {
    setPrevSongId(songId)
    setLyricLines([])
    const noLyricSong = songId == null || songId <= 0
    setEmptyMode(noLyricSong ? 'none' : null)
    setLyricRevealed(noLyricSong)
    setSongSwitching(songId != null)
    onSongSwitch?.()
  }

  useEffect(() => {
    if (songId == null || songId <= 0) return
    let cancelled = false
    const loadLyric = async () => {
      try {
        const { data } = await apiGet<NcmLyricResponse>(
          `/api/music/ncm/lyric?id=${songId}`
        )
        if (cancelled) return
        const raw = data?.lrc?.lyric ?? ''
        if (!raw.trim()) {
          setLyricLines([])
          setEmptyMode('none')
        } else if (raw.includes('纯音乐')) {
          // 纯音乐用单行占位
          setLyricLines([])
          setEmptyMode('pure')
        } else {
          setLyricLines(
            mergeLyrics(
              raw,
              data?.tlyric?.lyric ?? '',
              data?.romalrc?.lyric ?? data?.rlyric?.lyric
            )
          )
          setEmptyMode(null)
        }
      } catch (err) {
        console.error('[useLyricTrack] 获取歌词失败:', err)
        if (!cancelled) {
          setLyricLines([])
          setEmptyMode('none')
        }
      }
      if (!cancelled) {
        // 等字体就绪 + 双帧布局稳定后再显示，1.5s 超时避免阻塞
        const fontsReady = document.fonts?.ready ?? Promise.resolve()
        const timeout = new Promise((resolve) => setTimeout(resolve, 1500))
        Promise.race([fontsReady, timeout]).then(() => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              if (!cancelled) setLyricRevealed(true)
            })
          )
        })
      }
    }
    void loadLyric()
    return () => {
      cancelled = true
    }
  }, [songId])

  // B站 曲目歌词用 AI 字幕转换
  useEffect(() => {
    if (!currentKey?.startsWith('bili:')) return
    const bvid = biliBvid
    const cid = biliCid
    if (!bvid || !cid) return
    let cancelled = false
    void (async () => {
      try {
        const { data } = await apiGet<{
          lines?: Array<{ from: number; to: number; content: string }>
        }>(
          `/api/stream/bilibili/ai-subtitle?bvid=${bvid}&cid=${cid}&duration=${Math.round(
            (biliDurationMs ?? 0) / 1000
          )}`
        )
        if (cancelled) return
        const lines: LyricLine[] = (data?.lines ?? [])
          .filter((l) => l.content.trim() !== '')
          .map((l, i) => ({
            time: l.from,
            text: l.content,
            lyricLineKey: `bili:${bvid}:${cid}:${i}`,
          }))
        setLyricLines(lines)
        setEmptyMode(lines.length > 0 ? null : 'none')
      } catch {
        if (!cancelled) {
          // 字幕不可用则显示无歌词占位
          setLyricLines([])
          setEmptyMode('none')
        }
      }
      const fontsReady = document.fonts?.ready ?? Promise.resolve()
      const timeout = new Promise((resolve) => setTimeout(resolve, 800))
      Promise.race([fontsReady, timeout]).then(() => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (!cancelled) setLyricRevealed(true)
          })
        )
      })
    })()
    return () => {
      cancelled = true
    }
  }, [currentKey, biliBvid, biliCid, biliDurationMs])

  useEffect(() => {
    if (!songSwitching) return
    const timer = setTimeout(() => setSongSwitching(false), 700)
    return () => clearTimeout(timer)
  }, [songSwitching])

  return { lyricLines, emptyMode, lyricRevealed, songSwitching }
}
