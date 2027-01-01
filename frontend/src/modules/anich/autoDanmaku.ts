/**
 * AniCh 自动弹幕：当前播放的 AniCh 分集自动拉取弹幕并挂成轨道。
 *
 * 后端 anichProvider.Danmaku 会先拉 AniCh 服务端弹幕，服务端为空时再按分集
 * playbackParams.sites 聚合第三方（B站/腾讯/弹弹play），这里只需把分集自带的
 * playbackParams（sites/duration/bgmSubjectId）原样回传给 /api/stream/danmaku/fetch。
 */
import { fetchDanmaku } from '@/modules/danmaku/api'
import { useDanmakuStore } from '@/store/danmakuStore'
import type { AnichEpisode } from './types'

/** 本会话自动创建的轨道 id，用于切集/切影片时只清理自动挂上的轨道，不动手动轨道 */
const autoTrackIds = new Set<string>()
/** 正在拉取的轨道（带启动时的代际），避免同一集重复请求 */
const inFlight = new Map<string, { token: number; promise: Promise<boolean> }>()
/** 切换代际：切走后丢弃仍在途的自动拉取结果 */
let generation = 0

function trackIdOf(episode: AnichEpisode): string {
  return `anich:${episode.id}`
}

function labelOf(episode: AnichEpisode, fallbackTitle: string): string {
  const params = episode.playbackParams ?? {}
  const bangumiTitle =
    typeof params.bangumiTitle === 'string' ? params.bangumiTitle.trim() : ''
  if (bangumiTitle && episode.title) {
    return `${bangumiTitle} · ${episode.title}`
  }
  return fallbackTitle || episode.title || bangumiTitle || 'AniCh'
}

async function removeAutoTracks(keepTrackId?: string): Promise<void> {
  for (const trackId of [...autoTrackIds]) {
    if (keepTrackId && trackId === keepTrackId) continue
    autoTrackIds.delete(trackId)
    const store = useDanmakuStore.getState()
    if (!store.tracks.some((track) => track.trackId === trackId)) continue
    try {
      await store.removeTrack(trackId)
    } catch (err) {
      console.warn('[anich] remove auto danmaku track failed:', err)
    }
  }
}

/** 切到非 AniCh 影片时清理本会话自动挂上的 AniCh 弹幕轨道 */
export async function clearAutoAnichDanmaku(): Promise<void> {
  generation += 1
  await removeAutoTracks()
}

/**
 * 为当前播放的 AniCh 分集自动挂弹幕轨道。
 *
 * - 轨道 id 与手动搜索添加保持一致（anich:<bangumiId>-<sort>），已存在则跳过；
 * - 切集时先清理本会话自动创建的旧轨道（手动添加的轨道不动）；
 * - 拉取被后续切集打断或分集没弹幕时静默放弃，不影响播放。
 *
 * @returns 是否新建了轨道
 */
export function syncAutoAnichDanmaku(
  episode: AnichEpisode,
  fallbackTitle = ''
): Promise<boolean> {
  const trackId = trackIdOf(episode)
  const pending = inFlight.get(trackId)
  // 未切集的重复触发直接复用同一个请求；切走再切回时旧请求代际已失效，重新发起
  if (pending && pending.token === generation) return pending.promise

  const token = ++generation
  const task = (async (): Promise<boolean> => {
    await removeAutoTracks(trackId)
    if (token !== generation) return false

    const store = useDanmakuStore.getState()
    if (store.tracks.some((track) => track.trackId === trackId)) {
      // 已存在（手动添加或本会话自动添加）：直接复用
      return false
    }

    let items
    try {
      items = await fetchDanmaku('anich', {
        id: episode.id,
        title: episode.title,
        episodeNumber: episode.episodeNumber,
        playbackParams: episode.playbackParams ?? {},
      })
    } catch (err) {
      // 自动挂弹幕失败不打断播放；切回该集或重新进房时还能再试
      console.warn('[anich] auto danmaku fetch failed:', err)
      return false
    }
    if (token !== generation) return false
    if (items.length === 0) return false
    if (
      useDanmakuStore
        .getState()
        .tracks.some((track) => track.trackId === trackId)
    ) {
      return false
    }

    await store.addTrack(
      trackId,
      labelOf(episode, fallbackTitle),
      'anich',
      items,
      0
    )
    autoTrackIds.add(trackId)
    return true
  })()

  inFlight.set(trackId, { token, promise: task })
  void task
    .finally(() => {
      const entry = inFlight.get(trackId)
      if (entry && entry.promise === task) inFlight.delete(trackId)
    })
    .catch(() => {})
  return task
}
