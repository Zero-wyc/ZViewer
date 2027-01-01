package anich

import (
	"math"

	"google.golang.org/protobuf/encoding/protowire"
)

// 最小 protobuf wire 解码：只按调研得到的字段号取值，未知字段直接跳过。
// 不引入 protoc 生成代码，避免为了几个只读响应新增构建链路。

type wireField struct {
	num   protowire.Number
	typ   protowire.Type
	u64   uint64
	bytes []byte
}

func parseWireFields(raw []byte) ([]wireField, error) {
	fields := make([]wireField, 0, 8)
	for len(raw) > 0 {
		num, typ, n := protowire.ConsumeTag(raw)
		if n < 0 {
			return nil, protowire.ParseError(n)
		}
		raw = raw[n:]
		field := wireField{num: num, typ: typ}
		switch typ {
		case protowire.VarintType:
			value, m := protowire.ConsumeVarint(raw)
			if m < 0 {
				return nil, protowire.ParseError(m)
			}
			field.u64 = value
			raw = raw[m:]
		case protowire.Fixed64Type:
			value, m := protowire.ConsumeFixed64(raw)
			if m < 0 {
				return nil, protowire.ParseError(m)
			}
			field.u64 = value
			raw = raw[m:]
		case protowire.BytesType:
			value, m := protowire.ConsumeBytes(raw)
			if m < 0 {
				return nil, protowire.ParseError(m)
			}
			field.bytes = value
			raw = raw[m:]
		case protowire.Fixed32Type:
			value, m := protowire.ConsumeFixed32(raw)
			if m < 0 {
				return nil, protowire.ParseError(m)
			}
			field.u64 = uint64(value)
			raw = raw[m:]
		default:
			m := protowire.ConsumeFieldValue(num, typ, raw)
			if m < 0 {
				return nil, protowire.ParseError(m)
			}
			raw = raw[m:]
			continue
		}
		fields = append(fields, field)
	}
	return fields, nil
}

func (f wireField) isBytes() bool   { return f.typ == protowire.BytesType }
func (f wireField) isVarint() bool  { return f.typ == protowire.VarintType }
func (f wireField) isFixed64() bool { return f.typ == protowire.Fixed64Type }
func (f wireField) text() string    { return string(f.bytes) }
func (f wireField) double() float64 { return math.Float64frombits(f.u64) }
func (f wireField) uint32() uint32  { return uint32(f.u64) }

// DecodeSearchResponse 解 /bangumi/search：1 repeated BangumiItem
func DecodeSearchResponse(raw []byte) ([]BangumiItem, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return nil, err
	}
	items := make([]BangumiItem, 0, 8)
	for _, field := range fields {
		if field.num != 1 || !field.isBytes() {
			continue
		}
		item, err := decodeBangumiItem(field.bytes)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func decodeBangumiItem(raw []byte) (BangumiItem, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return BangumiItem{}, err
	}
	var item BangumiItem
	for _, field := range fields {
		switch field.num {
		case 1:
			if field.isVarint() {
				item.ID = field.uint32()
			}
		case 2:
			if field.isBytes() {
				item.Title = field.text()
			}
		case 3:
			if field.isVarint() {
				item.Episode = field.uint32()
			}
		case 4:
			if field.isVarint() {
				item.EpisodesTotal = field.uint32()
			}
		case 5:
			if field.isBytes() {
				item.Status = field.text()
			}
		case 6:
			if field.isFixed64() {
				item.Date = field.double()
			}
		case 7:
			if field.isBytes() {
				item.Image = field.text()
			}
		case 8:
			if field.isBytes() {
				item.Tagline = field.text()
			}
		}
	}
	return item, nil
}

// DecodeEpisodesResponse 解 /bangumi/episodes/{id}：1 repeated Episode
func DecodeEpisodesResponse(raw []byte) ([]EpisodeData, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return nil, err
	}
	episodes := make([]EpisodeData, 0, 16)
	for _, field := range fields {
		if field.num != 1 || !field.isBytes() {
			continue
		}
		episode, err := decodeEpisodeData(field.bytes)
		if err != nil {
			return nil, err
		}
		episodes = append(episodes, episode)
	}
	return episodes, nil
}

func decodeEpisodeData(raw []byte) (EpisodeData, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return EpisodeData{}, err
	}
	var episode EpisodeData
	for _, field := range fields {
		switch field.num {
		case 1:
			if field.isVarint() {
				episode.Status = field.u64 != 0
			}
		case 2:
			if field.isVarint() {
				episode.Sort = field.uint32()
			}
		case 3:
			if field.isFixed64() {
				episode.Airdate = field.double()
			}
		case 4:
			if field.isVarint() {
				episode.Duration = field.uint32()
			}
		case 5:
			if field.isBytes() {
				site, err := decodeSite(field.bytes)
				if err != nil {
					return EpisodeData{}, err
				}
				episode.Sites = append(episode.Sites, site)
			}
		case 6:
			if field.isBytes() {
				rating, err := decodeRating(field.bytes)
				if err != nil {
					return EpisodeData{}, err
				}
				episode.Ratings = append(episode.Ratings, rating)
			}
		case 7:
			if field.isBytes() {
				episode.Image = field.text()
			}
		case 8:
			if field.isBytes() {
				episode.Title = field.text()
			}
		case 9:
			if field.isBytes() {
				episode.Overview = field.text()
			}
		case 10:
			if field.isVarint() {
				episode.OpStart = field.uint32()
			}
		case 11:
			if field.isVarint() {
				episode.OpEnd = field.uint32()
			}
		case 12:
			if field.isVarint() {
				episode.EdStart = field.uint32()
			}
		case 13:
			if field.isVarint() {
				episode.EdEnd = field.uint32()
			}
		}
	}
	return episode, nil
}

func decodeSite(raw []byte) (Site, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return Site{}, err
	}
	var site Site
	for _, field := range fields {
		switch field.num {
		case 1:
			if field.isBytes() {
				site.Site = field.text()
			}
		case 2:
			if field.isBytes() {
				site.ID = field.text()
			}
		}
	}
	return site, nil
}

func decodeRating(raw []byte) (Rating, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return Rating{}, err
	}
	var rating Rating
	for _, field := range fields {
		switch field.num {
		case 1:
			if field.isBytes() {
				rating.Site = field.text()
			}
		case 2:
			if field.isVarint() {
				rating.Score = field.uint32()
			}
		case 3:
			if field.isVarint() {
				rating.Count = field.uint32()
			}
		}
	}
	return rating, nil
}

// DecodeVodResponse 解 /vod/{bangumiId}/{episode}：1 repeated VodItem
func DecodeVodResponse(raw []byte) ([]VodItem, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return nil, err
	}
	items := make([]VodItem, 0, 16)
	for _, field := range fields {
		if field.num != 1 || !field.isBytes() {
			continue
		}
		item, err := decodeVodItem(field.bytes)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func decodeVodItem(raw []byte) (VodItem, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return VodItem{}, err
	}
	var item VodItem
	for _, field := range fields {
		switch field.num {
		case 1:
			if field.isBytes() {
				item.URL = field.text()
			}
		case 2:
			if field.isVarint() {
				item.Sort = field.uint32()
			}
		case 3:
			if field.isBytes() {
				item.Type = field.text()
			}
		case 4:
			if field.isBytes() {
				item.Caption = field.text()
			}
		case 5:
			if field.isBytes() {
				item.From = field.text()
			}
		case 6:
			if field.isBytes() {
				item.Title = field.text()
			}
		}
	}
	return item, nil
}
