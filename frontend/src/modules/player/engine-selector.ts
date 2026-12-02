/**
 * 按源格式与音频轨选引擎：dash/含 audioUrl → DASH，hls → HLS，flv → FLV，
 * 需浏览器重封装/转码 → playsvideo，其余 → Direct。
 * playsvideo 的唯一门控是影片级开关，关闭即强制原生播放，失败不回退
 */
import type { PlayerEngine, PlayerSource } from './types'
import { hlsEngine } from './engines/hls-engine'
import { flvEngine } from './engines/flv-engine'
import { directEngine } from './engines/direct-engine'
import { videojs10Engine } from './engines/videojs10-engine'
import { videojs10DashEngine } from './engines/videojs10-dash-engine'
import {
  playsVideoEngine,
  isPlaysVideoSupported,
} from './engines/playsvideo-engine'
import { needsBrowserTranscode } from '@/lib/audioCodecs'

/** 所有引擎实例（单例，无需重复创建） */
const ENGINES: Record<string, PlayerEngine> = {
  hls: hlsEngine,
  flv: flvEngine,
  direct: directEngine,
  playsvideo: playsVideoEngine,
  videojs10: videojs10Engine,
  'videojs10-dash': videojs10DashEngine,
}

/** 直链引擎：默认 videojs10，localStorage 键为 '0' 时回退经典 direct */
function selectDirectEngine(): PlayerEngine {
  try {
    if (localStorage.getItem('zviewer-vjs10-engine') === '0') {
      return ENGINES.direct
    }
  } catch {
    // 隐私模式等 localStorage 不可用场景：默认试点引擎
  }
  return ENGINES.videojs10
}

/** 浏览器不支持但可重封装为 fMP4 的容器：目前只有 TS（MPEG-2 video 不支持） */
const REMUX_ONLY_FORMATS = ['ts']

/**
 * 判断是否交 playsvideo：影片级开关是唯一门控，缺省视为允许。
 * ts 必走重封装；mkv 一律交 playsvideo；其他容器仅在音轨不被浏览器支持时介入。
 * 供格式预检与引擎选择共用，避免两处判定漂移
 */
export function shouldUsePlaysVideo(source: PlayerSource): boolean {
  if (!isPlaysVideoSupported()) return false
  // 缺省沿用后端 !== false 宽松语义
  if (source.playsvideoEnabled === false) return false
  const format = source.format
  if (format && (REMUX_ONLY_FORMATS as string[]).includes(format)) return true
  if (format === 'mkv') return true

  return !!source.audioCodec && needsBrowserTranscode(source.audioCodec)
}

/** 按源数据选择播放引擎 */
export function selectEngine(source: PlayerSource): PlayerEngine {
  // DASH 源或含独立音频轨 → DASH 引擎
  if (source.format === 'dash' || source.audioUrl) {
    return ENGINES['videojs10-dash']
  }
  if (source.format === 'hls') {
    return ENGINES.hls
  }
  if (source.format === 'flv') {
    return ENGINES.flv
  }
  if (shouldUsePlaysVideo(source)) {
    return ENGINES.playsvideo
  }
  return selectDirectEngine()
}
