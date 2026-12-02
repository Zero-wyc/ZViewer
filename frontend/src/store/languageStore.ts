import { create } from 'zustand'
import {
  detectLanguage,
  i18next,
  isLanguage,
  storeLanguage,
  type Language,
} from '@/i18n'

/**
 * 界面语言，只存 localStorage，不写服务端设置
 *
 * 切换后 App 顶层订阅变化会整树重渲染，组件里直接调 t()，无需 useTranslation()
 */
interface LanguageState {
  language: Language
  setLanguage: (language: Language) => void
}

export const useLanguageStore = create<LanguageState>((set) => ({
  language: isLanguage(i18next.language) ? i18next.language : detectLanguage(),
  setLanguage: (language) => {
    storeLanguage(language)
    void i18next.changeLanguage(language)
    set({ language })
  },
}))
