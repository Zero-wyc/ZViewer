/**
 * 字幕渲染器偏好：仅存 localStorage，不参与 subtitle-update 广播
 * 环境不支持 libass 时由 resolveSubtitleRenderer 降级
 */
import { useCallback, useState } from 'react'
import {
  detectLibassSupport,
  type LibassSupportResult,
  type SubtitleRendererPreference,
} from '@/lib/subtitle-renderer-support'

export const SUBTITLE_RENDERER_STORAGE_KEY = 'zviewer.subtitle.renderer'

/** 读取偏好，localStorage 不可用时返回默认值 */
export function readSubtitleRendererPreference(): SubtitleRendererPreference {
  try {
    const raw = window.localStorage.getItem(SUBTITLE_RENDERER_STORAGE_KEY)
    if (raw === 'libass' || raw === 'compat') return raw
  } catch {
    // localStorage 被禁用时仅影响记忆
  }
  return 'libass'
}

export interface SubtitleRenderMode {
  /** 用户偏好 */
  preference: SubtitleRendererPreference
  setPreference: (next: SubtitleRendererPreference) => void
  /** 环境是否支持 libass（缺 wasm/worker/OffscreenCanvas 时为 false） */
  supported: boolean
  /** 缺失的能力（日志/提示用） */
  missing: LibassSupportResult['missing']
  /** 环境层面最终会不会走 libass（轨道级降级由 SubtitleLayer 决定） */
  libassActive: boolean
}

export function useSubtitleRenderMode(): SubtitleRenderMode {
  // 能力探测只做一次：运行期不会突然多出 OffscreenCanvas
  const [support] = useState<LibassSupportResult>(() => detectLibassSupport())
  const [preference, setPreferenceState] = useState<SubtitleRendererPreference>(
    readSubtitleRendererPreference
  )

  const setPreference = useCallback((next: SubtitleRendererPreference) => {
    setPreferenceState(next)
    try {
      window.localStorage.setItem(SUBTITLE_RENDERER_STORAGE_KEY, next)
    } catch {
      // 存不进去就只在本次会话生效
    }
  }, [])

  return {
    preference,
    setPreference,
    supported: support.supported,
    missing: support.missing,
    libassActive: preference === 'libass' && support.supported,
  }
}
