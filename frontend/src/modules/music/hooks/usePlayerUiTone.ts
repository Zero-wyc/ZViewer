/**
 * 播放页两套色调：uiTone 手动切换，作用于播放卡与歌词面板（需与卡底 tint 同组）
 * toolbarTone 跟随主题，作用于悬出在背景上的工具栏
 * 切换只改变量与 tint，禁止给容器加 opacity/transform（会破坏冰霜层）
 */
import { useCallback, useState } from 'react'
import { useThemeStore } from '@/store/themeStore'
import {
  PLAYER_UI_TONE_STORAGE_KEY,
  loadPlayerUiTone,
  type PlayerUiTone,
} from '../utils/playerTone'

export function usePlayerUiTone() {
  const [uiTone, setUiTone] = useState<PlayerUiTone>(loadPlayerUiTone)

  const toggleUiTone = useCallback(() => {
    setUiTone((prev) => {
      const next: PlayerUiTone = prev === 'light' ? 'dark' : 'light'
      try {
        localStorage.setItem(PLAYER_UI_TONE_STORAGE_KEY, JSON.stringify(next))
      } catch {
        // ignore（存储不可用）
      }
      return next
    })
  }, [])

  /** 工具栏色调跟随主题 */
  const isDark = useThemeStore((s) => s.isDark)
  const toolbarTone: PlayerUiTone = isDark ? 'dark' : 'light'

  return { uiTone, toggleUiTone, toolbarTone }
}
