import {
  AnimeSourceBrowser,
  type AnimeSourceBrowserProps,
} from '@/modules/anime-browser'
import { getAnichSources, searchAnich, getAnichEpisodes } from './api'
import { t } from '@/i18n'

export function AnichSelector(props: AnimeSourceBrowserProps) {
  return (
    <AnimeSourceBrowser
      {...props}
      kind="anich"
      title={t('AniCh 番剧源')}
      getSources={getAnichSources}
      search={searchAnich}
      getEpisodes={getAnichEpisodes}
    />
  )
}
