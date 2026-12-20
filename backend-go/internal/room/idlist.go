package room

import "encoding/json"

// parseIDList 解析 JSON 数组列（失败按空列表）
func parseIDList(raw string) []int64 {
	if raw == "" {
		return []int64{}
	}
	var ids []int64
	if err := json.Unmarshal([]byte(raw), &ids); err != nil || ids == nil {
		return []int64{}
	}
	return ids
}

// encodeIDList 编码 JSON 数组列
func encodeIDList(ids []int64) string {
	if ids == nil {
		ids = []int64{}
	}
	data, _ := json.Marshal(ids)
	return string(data)
}

// appendID 在不存在时追加并返回新列表；已存在返回 nil（调用方据此跳过写库）
func appendID(raw string, id int64) []int64 {
	list := parseIDList(raw)
	if containsID(list, id) {
		return nil
	}
	return append(list, id)
}

// removeID 在存在时移除并返回新列表；不存在返回 nil（调用方据此跳过写库）
func removeListID(raw string, id int64) []int64 {
	list := parseIDList(raw)
	if !containsID(list, id) {
		return nil
	}
	next := make([]int64, 0, len(list)-1)
	for _, existing := range list {
		if existing != id {
			next = append(next, existing)
		}
	}
	return next
}

func idListContains(raw string, id int64) bool {
	return containsID(parseIDList(raw), id)
}
