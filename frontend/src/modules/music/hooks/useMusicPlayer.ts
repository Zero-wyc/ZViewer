/** 音乐播放器 Context 与消费 hook；Provider 组件见 ../MusicPlayerContext.tsx */
import { createContext, useContext } from 'react'
import type { UseListenTogetherResult } from './useListenTogether'
import type { PlayMode } from '../types'
import { t } from '@/i18n'

export interface MusicPlayerContextValue extends UseListenTogetherResult {
  /**
   * 是否播放（play/pause 事件镜像）
   * positionSec 不进 context：timeupdate 4-8Hz 更新会让所有消费者重渲染
   * 需要进度时用 usePlaybackPosition(quantum) 或 getPositionSec()
   */
  isPlaying: boolean
  /** 播放模式 */
  playMode: PlayMode
}

export const MusicPlayerContext = createContext<MusicPlayerContextValue | null>(
  null
)

/** 消费音乐播放器上下文（必须在 MusicPlayerProvider 内使用） */
export function useMusicPlayer(): MusicPlayerContextValue {
  const ctx = useContext(MusicPlayerContext)
  if (!ctx) {
    throw new Error(t('useMusicPlayer 必须在 MusicPlayerProvider 内使用'))
  }
  return ctx
}
