/** 添加影片面板支持的来源类型（表单侧与面板侧共用） */
export type SourceType =
  | 'bilibili'
  | 'mp4'
  | 'webdav'
  | 'ftp'
  | 'openlist'
  | 'emby'
  | 'jellyfin'
  | 'anime'
  | 'kazumi'
  | 'anich'
  | 'cms'
  | 'hghub'
  // Twitch 直播：频道链接，一步解析入库（无清晰度中间态）
  | 'twitch'
  // 本地规则库，属「全网搜片」分组；搜索在弹窗内完成，不走来源表单
  | 'crawler'
  | 'server-files'
