/** 音质角标：查询真实采样率/比特率，失败回退设置档位；切歌清空旧值 */
import { useEffect, useMemo, useState } from 'react'
import { apiGet } from '../musicApi'
import { useMusicSettingsStore } from '../store-settings'

interface SongQuality {
  sr: number
  br: number
  level: string
}

/**
 * @param songId 网易云歌曲 id（B站 条目不查询）
 * @returns 角标文案 `${sr/1000}KHz/${br/1000}Kbps/LEVEL`，缺失字段段隐藏
 */
export function useSongQuality(songId: number | null | undefined) {
  const level = useMusicSettingsStore((s) => s.level)
  const [songQuality, setSongQuality] = useState<SongQuality | null>(null)
  // 切歌清空旧音质
  const qualitySongId = songId ?? null
  const [prevQualitySongId, setPrevQualitySongId] = useState<number | null>(
    qualitySongId
  )
  if (!Object.is(prevQualitySongId, qualitySongId)) {
    setPrevQualitySongId(qualitySongId)
    setSongQuality(null)
  }
  useEffect(() => {
    if (songId == null || songId <= 0) {
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const { data } = await apiGet<{
          success?: boolean
          sr?: number
          br?: number
          level?: string
        }>(`/api/music/song-quality?songId=${songId}&level=${level}`)
        if (!cancelled) {
          setSongQuality({
            sr: typeof data?.sr === 'number' ? data.sr : 0,
            br: typeof data?.br === 'number' ? data.br : 0,
            level: typeof data?.level === 'string' ? data.level : '',
          })
        }
      } catch {
        if (!cancelled) setSongQuality(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [songId, level])

  /** 音质角标文案，缺失字段段隐藏；失败时仅显示设置档位 */
  const qualityLabel = useMemo(() => {
    const parts: string[] = []
    if (songQuality && songQuality.sr > 0)
      parts.push(`${songQuality.sr / 1000}KHz`)
    if (songQuality && songQuality.br > 0)
      parts.push(`${Math.round(songQuality.br / 1000)}Kbps`)
    parts.push((songQuality?.level || level).toUpperCase())
    return parts.join('/')
  }, [songQuality, level])

  return qualityLabel
}
