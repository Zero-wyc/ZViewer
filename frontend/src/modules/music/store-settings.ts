/**
 * 音乐设置 store：zustand persist 到 localStorage（zviewer-music-settings），改动即保存
 * 只保留 Web 环境有意义的分组，Electron 专属项未迁移
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

/** 音质档位，值与网易云 level 参数一致 */
export const MUSIC_LEVEL_OPTIONS = [
  { label: '标准', value: 'standard' },
  { label: '较高', value: 'higher' },
  { label: '极高', value: 'exhigh' },
  { label: '无损', value: 'lossless' },
  { label: 'Hi-Res', value: 'hires' },
  { label: '高清环绕声', value: 'jyeffect' },
  { label: '沉浸环绕声', value: 'sky' },
  { label: '杜比全景声', value: 'dolby' },
  { label: '超清母带', value: 'jymaster' },
] as const

export interface MusicSettings {
  /** 播放音质（网易云 level 参数；后端 stream 按档位降级取流） */
  level: string
  /**
   * 音源直连：<audio> 直连网易云 CDN，服务器只解析不转发，
   * 直链失效直接报错不回退
   */
  directSource: boolean
  /**
   * 播放器毛玻璃封面背景：关闭后显示不模糊的封面，
   * 开启时模糊半径由 coverBlurLevel 决定
   */
  coverBlur: boolean
  /** 封面背景模糊度（px，0-100，默认 50；仅 coverBlur 开启时生效） */
  coverBlurLevel: number
  /** 播放页背景压暗（%，0=不压暗，100=全黑）：黑色遮罩盖在封面/视频背景之上、内容之下 */
  bgDim: number
  /** 歌词模糊（非当前行 blur，当前行保持清晰） */
  lyricBlur: boolean
  /** 歌词模糊浓度（非当前行模糊半径 px，0-10，0.5 步进；开关仍由 lyricBlur 控制） */
  lyricBlurLevel: number
  /** 当前歌词行高亮遮罩透明度（%，0-100，100=不透明黑条） */
  lyricMaskOpacity: number
  /** 当前歌词行高亮遮罩模糊度（px，0 关闭） */
  lyricMaskBlur: number
  /** 显示歌曲翻译（/lyric tlyric） */
  showSongTranslation: boolean
  /** 歌曲无缝衔接（预缓冲下一首音频） */
  gaplessPlayback: boolean
  /** 音频可视化（播放器底部 EQ 频谱动画） */
  audioVisualizer: boolean
  /**
   * 音量均衡：旁路测量响度，把偏响的曲目压低到统一目标，只压不升
   * 纯本地行为，不参与同步；浏览器不支持 captureStream 时静默失效
   */
  volumeNormalize: boolean
  /** 搜索联想下拉条目数量 */
  searchAssistLimit: number
  /** 歌词字体大小（px） */
  lyricSize: number
  /** 歌词翻译字体大小（px） */
  tlyricSize: number
  /** 罗马歌词字体大小（px） */
  rlyricSize: number
  /** 歌词间奏倒计时判定阈值（秒） */
  lyricInterlude: number
  /**
   * 视频背景 CLI 高画质：走本地 CLI 代理（用户自己的 B站 Cookie）取大会员 DASH 流，
   * 关闭或 CLI 未连接时回退服务器解析的 720P MP4
   */
  musicVideoCli: boolean
  /**
   * 视频背景服务器解析 DASH：CLI 高画质未启用或未连接时生效
   * false（默认）解析 720P MP4 直链，兼容性最好；true 解析 DASH 双轨，
   * 清晰度跟随账号，音频由 MSE 合流，背景仍静音。CLI 路径优先，本项被绕过
   */
  musicVideoServerDash: boolean
  /**
   * 视频背景分辨率（B站 qn，0=跟随账号默认档）：仅 DASH 路径生效，MP4 固定 720P
   * 120=4K / 116=1080P60 / 112=1080P 高码率 / 80=1080P / 74=720P60 /
   * 64=720P / 32=480P / 16=360P
   */
  musicVideoQn: number
  /** 视频背景画面适配：cover 裁切铺满（默认）、contain 完整显示、fill 拉伸填充 */
  bgVideoFit: 'contain' | 'cover' | 'fill'
  /** 视频背景模糊度（px，0-40，默认 0）；模糊时视频同步放大补偿边缘羽化 */
  videoBlurLevel: number
  /**
   * 歌词页 UI 整体透明度（%，30-100）：只作用于前景 UI，背景不受影响
   */
  uiOpacity: number
  /**
   * 歌词页 UI 毛玻璃模糊浓度（px，0-40，默认 12），即 backdrop-filter 半径
   */
  uiBlurLevel: number
  /**
   * B站 封面形状，仅哔哩哔哩歌曲的歌词页封面生效：square 正方形（默认）、
   * original 原版 16:9
   */
  biliCoverShape: 'original' | 'square'
  /**
   * B站 视频自动连播（默认开启）：按顺序播放模式下播到末尾时拉相关推荐续播
   */
  biliAutoContinue: boolean
  /**
   * B站 红心收藏目标，默认「Music」，收藏夹不存在时后端按名称创建
   */
  biliLikeFavTitle: string
  /**
   * 顶部导航折叠（默认开启）：网易云四个分区合并为一个按钮，
   * 关闭后恢复五按钮排版
   */
  musicNavCollapsed: boolean
  /**
   * B站 音源弹幕（默认开启）：按 cid 拉官方弹幕悬浮展示，
   * 样式与一起看共用 danmakuStore
   */
  biliDanmakuEnabled: boolean
  /**
   * B站 弹幕层级（默认 UI 底部）：false 铺在背景之上、被前景 UI 遮挡，
   * true 悬浮于播放卡与歌词之上
   */
  biliDanmakuAboveUi: boolean
  /**
   * 进入一起听的默认页面：netease 网易云首页（默认）、bilibili
   * 刷新后的页面恢复优先于本设置
   */
  defaultSourcePage: 'netease' | 'bilibili'
}

export const DEFAULT_MUSIC_SETTINGS: MusicSettings = {
  level: 'lossless',
  directSource: false,
  coverBlur: true,
  coverBlurLevel: 50,
  bgDim: 0,
  lyricBlur: false,
  lyricBlurLevel: 2.5,
  lyricMaskOpacity: 100,
  lyricMaskBlur: 0,
  showSongTranslation: true,
  gaplessPlayback: false,
  audioVisualizer: false,
  volumeNormalize: false,
  searchAssistLimit: 8,
  lyricSize: 20,
  tlyricSize: 14,
  rlyricSize: 12,
  lyricInterlude: 13,
  musicVideoCli: false,
  musicVideoServerDash: false,
  musicVideoQn: 0,
  bgVideoFit: 'cover',
  videoBlurLevel: 0,
  uiOpacity: 100,
  uiBlurLevel: 12,
  biliCoverShape: 'square',
  biliAutoContinue: true,
  biliLikeFavTitle: 'Music',
  musicNavCollapsed: true,
  biliDanmakuEnabled: true,
  biliDanmakuAboveUi: false,
  defaultSourcePage: 'netease',
}

interface MusicSettingsState extends MusicSettings {
  /** 局部更新（改动即持久化） */
  set: (patch: Partial<MusicSettings>) => void
  /** 恢复全部默认 */
  reset: () => void
}

export const useMusicSettingsStore = create<MusicSettingsState>()(
  persist(
    (set) => ({
      ...DEFAULT_MUSIC_SETTINGS,
      set: (patch) => set(patch),
      reset: () => set({ ...DEFAULT_MUSIC_SETTINGS }),
    }),
    {
      name: 'zviewer-music-settings',
      version: 2,
      // v2 变更了三项默认值（弹幕层级、背景适配、封面形状）：
      // 持久化值仍等于旧默认的迁到新默认，用户改过的不动
      migrate: (persisted, version) => {
        const state = (persisted ?? {}) as Partial<MusicSettingsState>
        if (version < 2) {
          if (state.bgVideoFit === 'contain') state.bgVideoFit = 'cover'
          if (state.biliCoverShape === 'original')
            state.biliCoverShape = 'square'
          if (state.biliDanmakuAboveUi === true)
            state.biliDanmakuAboveUi = false
        }
        return state as MusicSettingsState
      },
    }
  )
)

/** 数字设置收敛（≥1 整数，非法回退默认值） */
export function normalizeNumberSetting(
  value: number,
  fallback: number
): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(1, Math.round(value))
}

/** 音质档位合法性（非法值回退默认无损） */
export function normalizeMusicLevel(level: string): string {
  return MUSIC_LEVEL_OPTIONS.some((o) => o.value === level)
    ? level
    : DEFAULT_MUSIC_SETTINGS.level
}

/** 视频背景画面适配合法性（非法值回退默认裁切铺满） */
export function normalizeBgVideoFit(fit: string): MusicSettings['bgVideoFit'] {
  return fit === 'fill' || fit === 'contain' ? fit : 'cover'
}

/** B站 封面形状合法性（非法值回退默认正方形） */
export function normalizeBiliCoverShape(
  shape: string
): MusicSettings['biliCoverShape'] {
  return shape === 'original' ? 'original' : 'square'
}

/** B站 红心收藏夹名称合法性（空白回退默认「Music」） */
export function normalizeBiliLikeFavTitle(title: string): string {
  const trimmed = typeof title === 'string' ? title.trim() : ''
  return trimmed || DEFAULT_MUSIC_SETTINGS.biliLikeFavTitle
}

/** 进入一起听默认页合法性（非法值回退网易云首页） */
export function normalizeDefaultSourcePage(
  page: string
): MusicSettings['defaultSourcePage'] {
  return page === 'bilibili' ? 'bilibili' : 'netease'
}
