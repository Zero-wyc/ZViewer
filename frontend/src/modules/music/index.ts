/**
 * 一起听模块公共 API
 */

export type {
  NcmSong,
  MusicQueueItem,
  PlayMode,
  MusicSyncState,
  MusicControlRequest,
  MusicControlResponse,
  NcmLoginStatus,
  NcmBannerItem,
  NcmPlaylistCard,
  NcmArtistCard,
  NcmAlbumCard,
  NcmToplistCard,
  NcmNewSongCard,
} from './types'

export { useMusicStore, musicItemKey, parseMusicKey } from './store'
export type { MusicState, MusicPage } from './store'

export { MusicPlayerProvider } from './MusicPlayerContext'
export type { MusicPlayerProviderProps } from './MusicPlayerContext'
export { useMusicPlayer, MusicPlayerContext } from './hooks/useMusicPlayer'
export type { MusicPlayerContextValue } from './hooks/useMusicPlayer'

export { useListenTogether } from './hooks/useListenTogether'
export type {
  UseListenTogetherOptions,
  UseListenTogetherResult,
} from './hooks/useListenTogether'

export { useNcmLogin, ncmVipLabel } from './hooks/useNcmLogin'
export type { NcmQrStatus, UseNcmLoginResult } from './hooks/useNcmLogin'

export { useQueueAdd, songToUpsertItem } from './hooks/useQueueAdd'
export type { UseQueueAddResult, QueueUpsertItem } from './hooks/useQueueAdd'

export { MusicAppShell } from './components/MusicAppShell'
export type { MusicAppShellProps } from './components/MusicAppShell'
export { ListenTogetherPanel } from './components/ListenTogetherPanel'
export type { ListenTogetherPanelProps } from './components/ListenTogetherPanel'
export { MusicBetaNotice } from './components/MusicBetaNotice'
export { SongRow, EqBars } from './components/SongRow'
export type { SongRowProps } from './components/SongRow'

export { mergeLyrics } from './utils/lrc'
export type { LyricLine } from './utils/lrc'
