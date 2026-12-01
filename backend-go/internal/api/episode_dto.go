package api

import "zviewer/backend/internal/anime"

// 动漫类端点共用的 episode DTO 解析，anime 与 anisubs 的 /resolve 规则相同

// normalizeEpisodeFields 拆出 episode 的公共字段
//
// id、title 缺失或为 null 时取空串；集号取 Number 值，0 或非法值按 1
// playbackParams 必须是对象，否则给空对象
func normalizeEpisodeFields(raw map[string]any) (id, title string, episodeNumber float64, params map[string]any) {
	if value, present := raw["id"]; present && value != nil {
		id = anime.JSString(value)
	}
	if value, present := raw["title"]; present && value != nil {
		title = anime.JSString(value)
	}
	episodeNumber = 1
	if value, present := raw["episodeNumber"]; present {
		if number, ok := anime.ToFloat(value); ok && number != 0 {
			episodeNumber = number
		}
	}
	params = map[string]any{}
	if value, ok := raw["playbackParams"].(map[string]any); ok {
		params = value
	}
	return id, title, episodeNumber, params
}
