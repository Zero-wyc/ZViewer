/**
 * 播放页 UI 深浅色的数据层：持久化 key、偏好读取、三组容器级 CSS 变量与卡底 tint
 * uiTone 的 state 与 toggle 见 hooks/usePlayerUiTone.ts
 */
import type { CSSProperties } from 'react'

/** UI 深浅：light 亮玻璃配深字，dark 暗玻璃配浅字 */
export type PlayerUiTone = 'light' | 'dark'

/** 播放页 UI 深浅色持久化 key */
export const PLAYER_UI_TONE_STORAGE_KEY = 'zviewer-player-ui-tone'

/** 读取 UI 深浅色偏好，缺失或非法时回退 light */
export function loadPlayerUiTone(): PlayerUiTone {
  try {
    if (localStorage.getItem(PLAYER_UI_TONE_STORAGE_KEY) === '"dark"') {
      return 'dark'
    }
  } catch {
    // 隐私模式等存储不可用
  }
  return 'light'
}

/**
 * 三组容器级 CSS 变量，随 UI 深浅整体翻转：TOOLBAR 工具栏文字三色、CARD 播放卡文字与派生色、LYRIC_PANEL 歌词面板
 * 跨域视频源画入 canvas 会永久污染采样画布，clearRect 无法解除，因此不做背景采样自适应
 */
/** 工具栏色调：light 白图标（与浅色模式同侧，不反色），dark 深色图标
 *  on-surface / on-surface-variant 供按钮 var() 引用，--lt-tone-inverse 供评论数徽章 */
export const TOOLBAR_TONE_VARS = {
  light: {
    '--md-sys-color-on-surface': '#ffffff',
    '--md-sys-color-on-surface-variant': 'rgba(255, 255, 255, 0.5)',
    '--lt-tone-inverse': '#1c1c1c',
  },
  dark: {
    '--md-sys-color-on-surface': '#1c1c1c',
    '--md-sys-color-on-surface-variant': 'rgba(0, 0, 0, 0.5)',
    '--lt-tone-inverse': '#ffffff',
  },
} as Record<PlayerUiTone, CSSProperties>

/** 播放卡容器变量：light 亮玻璃黑字，dark 暗玻璃白字 */
export const CARD_TONE_VARS = {
  light: {
    '--md-sys-color-on-surface': '#000000',
    '--md-sys-color-on-surface-variant': '#000000',
    '--md-sys-color-surface-container-high': 'rgba(255, 255, 255, 0.6)',
  },
  dark: {
    '--md-sys-color-on-surface': '#ffffff',
    '--md-sys-color-on-surface-variant': '#ffffff',
    '--md-sys-color-surface-container-high': 'rgba(255, 255, 255, 0.12)',
  },
} as Record<PlayerUiTone, CSSProperties>

/** 歌词面板容器变量，语义同 TOOLBAR_TONE_VARS */
export const LYRIC_PANEL_TONE_VARS = {
  light: {
    '--md-sys-color-on-surface': '#1c1c1c',
    '--md-sys-color-surface': '#ffffff',
  },
  dark: {
    '--md-sys-color-on-surface': '#ffffff',
    '--md-sys-color-surface': '#141418',
  },
} as Record<PlayerUiTone, CSSProperties>

/** 播放卡底部 tint；竖屏 alpha 略高，卡面小需更实的底托住文字对比度 */
export const CARD_TINT = {
  light: {
    portrait: 'rgba(255, 255, 255, 0.55)',
    desktop: 'rgba(255, 255, 255, 0.45)',
  },
  dark: {
    portrait: 'rgba(0, 0, 0, 0.55)',
    desktop: 'rgba(0, 0, 0, 0.45)',
  },
} as Record<PlayerUiTone, { portrait: string; desktop: string }>
