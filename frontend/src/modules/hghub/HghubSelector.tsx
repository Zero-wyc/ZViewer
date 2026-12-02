import {
  AnimeSourceBrowser,
  type AnimeSourceBrowserProps,
} from '@/modules/anime-browser'
import { getHghubSources, getHghubEpisodes, searchHghub } from './api'
import { t } from '@/i18n'

/** HPP 插件源选择器，复用 AnimeSourceBrowser；源即用户导入的插件，一个插件对应一台站点 */
export function HghubSelector(props: AnimeSourceBrowserProps) {
  return (
    <AnimeSourceBrowser
      {...props}
      kind="hghub"
      title={t('HGhub 插件源')}
      getSources={getHghubSources}
      search={searchHghub}
      getEpisodes={getHghubEpisodes}
      noSourcesHint={t(
        '还没有可用的插件，请在管理面板「来源库」里导入 HPP 插件'
      )}
    />
  )
}
