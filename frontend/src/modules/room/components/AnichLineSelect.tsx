/**
 * AniCh 线路选择器（影片卡片内）：对已加入播放列表的 AniCh 影片手动切换播放线路。
 *
 * 线路列表首次点击下拉时加载（后端短缓存），选择后重新解析并写回影片 sourceMeta.lineId；
 * 当前正在播放的影片等 movie-list 广播到达后重载播放源，观众随房主广播自动同步。
 */
import { useMemo, useState } from 'react'
import { Select, type SelectOption } from '@/components/ui/Select'
import { message } from '@/components/ui/message'
import { useRoomStore, type AnichSourceMeta } from '@/store/roomStore'
import {
  buildAnichProxyUrl,
  getAnichLines,
  resolveAnichEpisode,
} from '@/modules/anich/api'
import type { AnichLine } from '@/modules/anich/types'
import { t } from '@/i18n'

export interface AnichLineSelectProps {
  movieId: number
}

function lineOptionLabel(line: Pick<AnichLine, 'index' | 'label'>): string {
  return `${t('线路 {{index}}', { index: line.index })} · ${line.label}`
}

/** 等待 movie-list 广播把指定线路写入 store（超时返回 false） */
function waitForMovieLine(
  movieId: number,
  lineId: string,
  timeoutMs = 3000
): Promise<boolean> {
  const matches = () => {
    const movie = useRoomStore.getState().movies.find((m) => m.id === movieId)
    const meta = movie?.sourceMeta
    const current =
      meta && 'kind' in meta && meta.kind === 'anich'
        ? ((meta as AnichSourceMeta).lineId ?? '')
        : ''
    return current === lineId
  }
  if (matches()) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    let timer = 0
    let unsubscribe = () => {}
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      unsubscribe()
      resolve(ok)
    }
    unsubscribe = useRoomStore.subscribe(() => {
      if (matches()) finish(true)
    })
    timer = window.setTimeout(() => finish(false), timeoutMs)
  })
}

export function AnichLineSelect({ movieId }: AnichLineSelectProps) {
  const movie = useRoomStore((s) => s.movies.find((m) => m.id === movieId))
  const roomId = useRoomStore((s) => s.roomId)
  const updateMovie = useRoomStore((s) => s.updateMovie)
  const triggerMovieSourceReload = useRoomStore(
    (s) => s.triggerMovieSourceReload
  )

  const [lines, setLines] = useState<AnichLine[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [switching, setSwitching] = useState(false)

  const meta =
    movie &&
    movie.sourceType === 'anich' &&
    movie.sourceMeta &&
    'kind' in movie.sourceMeta &&
    movie.sourceMeta.kind === 'anich'
      ? (movie.sourceMeta as AnichSourceMeta)
      : null
  const lineId = meta?.lineId ?? ''
  const lineIndex = meta?.lineIndex
  const lineLabel = meta?.lineLabel ?? ''

  const options = useMemo<SelectOption[]>(() => {
    const result: SelectOption[] = [{ label: t('自动（最优线路）'), value: '' }]
    if (lines) {
      for (const line of lines) {
        result.push({ label: lineOptionLabel(line), value: line.id })
      }
    } else if (lineId) {
      // 列表未加载时先用保存的标签占位，展开后替换成完整线路列表
      const fallbackLabel =
        lineIndex && lineLabel
          ? lineOptionLabel({ index: lineIndex, label: lineLabel })
          : lineLabel || t('已选线路')
      result.push({ label: fallbackLabel, value: lineId })
    }
    return result
  }, [lines, lineId, lineIndex, lineLabel])

  if (!movie || !meta || !meta.episode) return null

  const sourceId = meta.sourceId
  const episode = meta.episode

  const ensureLoaded = () => {
    if (lines || loading) return
    setLoading(true)
    getAnichLines(sourceId, episode)
      .then((list) => setLines(list))
      .catch((err) => {
        console.error('[AnichLineSelect] load lines error:', err)
        message.error(
          err instanceof Error ? err.message : t('获取线路列表失败')
        )
      })
      .finally(() => setLoading(false))
  }

  // 已加载列表里找不到保存的线路时展示「自动」（解析端同样回退自动）
  const currentValue = lines
    ? lines.some((line) => line.id === lineId)
      ? lineId
      : ''
    : lineId

  const handleChange = async (value: string) => {
    if (switching || !roomId) return
    const nextLineId = value
    if (nextLineId === lineId) return
    const selected = nextLineId
      ? lines?.find((line) => line.id === nextLineId)
      : undefined
    if (nextLineId && !selected) return

    const nextMeta: AnichSourceMeta = { ...meta }
    if (selected) {
      nextMeta.lineId = selected.id
      nextMeta.lineIndex = selected.index
      nextMeta.lineLabel = selected.label
    } else {
      delete nextMeta.lineId
      delete nextMeta.lineIndex
      delete nextMeta.lineLabel
    }

    const wasCurrent = movieId === useRoomStore.getState().currentMovieId
    setSwitching(true)
    try {
      const resolved = await resolveAnichEpisode(
        sourceId,
        episode,
        nextLineId || undefined
      )
      const finalUrl =
        movie.serverProxy === true
          ? buildAnichProxyUrl(resolved.url, resolved.headers, true)
          : resolved.url
      await updateMovie(roomId, movieId, {
        url: finalUrl,
        format: resolved.format,
        sourceMeta: nextMeta,
      })
      message.success(nextLineId ? t('已切换线路') : t('已恢复自动线路'))
      if (wasCurrent) {
        // 等 movie-list 广播把新线路写进 store 再重载，否则仍按旧线路解析
        void waitForMovieLine(movieId, nextLineId).then((ready) => {
          if (!ready) return
          if (useRoomStore.getState().currentMovieId !== movieId) return
          triggerMovieSourceReload()
        })
      }
    } catch (err) {
      console.error('[AnichLineSelect] change line error:', err)
      message.error(err instanceof Error ? err.message : t('切换播放线路失败'))
    } finally {
      setSwitching(false)
    }
  }

  return (
    <div onClickCapture={ensureLoaded} className="mt-1.5">
      <Select
        size="sm"
        value={currentValue}
        placeholder={loading ? t('加载中...') : t('选择线路')}
        options={options}
        disabled={switching}
        onChange={(value) => void handleChange(value)}
        aria-label={t('选择线路')}
      />
    </div>
  )
}
