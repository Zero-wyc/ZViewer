import {
  AnimeSourceBrowser,
  type AnimeSourceBrowserProps,
} from '@/modules/anime-browser'
import { getHghubSources, getHghubEpisodes, searchHghub } from './api'
import { t } from '@/i18n'

/**
 * HPP 插件源的选择器：复用通用 AnimeSourceBrowser（源下拉 → 搜索 → 卡片 → 选集）。
 *
 * 与 kazumi / cms 的差别只在数据来源：这里的「源」是用户导入的插件，
 * 一个插件就是一台站点；没有插件时提示去管理面板导入，而不是配订阅地址。
 */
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
