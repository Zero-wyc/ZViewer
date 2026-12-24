package whip

import (
	"errors"
	"fmt"
	"strings"
)

// offerInfo 是 WHIP offer 里 WHIP 与 Piik SFU 都需要的媒体事实
type offerInfo struct {
	audio bool
}

// normalizeOfferSDP 统一行尾为 CRLF 并保证以换行结束
//
// pion 的 SDP 解析器（Piik SFU 与 answer 生成都依赖它）要求最后一行也有换行符，
// 而 HTTP 客户端发来的 offer 尾部常常没有换行，直接透传会被解析成 EOF
func normalizeOfferSDP(raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	lines := strings.Split(normalized, "\n")
	for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\r\n") + "\r\n"
}

// inspectOffer 校验 OBS 的 WHIP offer：恰好一路 H.264 视频、至多一路 Opus 音频、
// 不带 simulcast（Piik SFU 2.x 只接受单层发布），并返回是否带音频
func inspectOffer(sdp string) (offerInfo, error) {
	normalized := strings.ReplaceAll(sdp, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	var video, audio int
	hasH264, hasOpus := false, false
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		switch {
		case strings.HasPrefix(line, "m=video"):
			video++
		case strings.HasPrefix(line, "m=audio"):
			audio++
		case strings.HasPrefix(line, "a=rtpmap:"):
			upper := strings.ToUpper(line)
			if strings.Contains(upper, " H264/") {
				hasH264 = true
			}
			if strings.Contains(upper, " OPUS/") {
				hasOpus = true
			}
		case strings.HasPrefix(line, "a=simulcast:"), strings.HasPrefix(line, "a=rid:"):
			return offerInfo{}, errors.New("不支持 simulcast 推流，请在 OBS 中关闭分层编码")
		}
	}
	if video != 1 {
		return offerInfo{}, fmt.Errorf("WHIP offer 必须恰好包含 1 路视频轨，实际 %d 路", video)
	}
	if audio > 1 {
		return offerInfo{}, fmt.Errorf("WHIP offer 至多包含 1 路音频轨，实际 %d 路", audio)
	}
	if !hasH264 {
		return offerInfo{}, errors.New("仅支持 H.264 视频编码")
	}
	if audio == 1 && !hasOpus {
		return offerInfo{}, errors.New("音频仅支持 Opus 编码")
	}
	return offerInfo{audio: audio == 1}, nil
}

// candidateLine 是一条 a=candidate 属性的取值（不带 a= 前缀）
type candidateLine struct {
	candidate     string
	sdpMid        string
	sdpMLineIndex int
}

// mergeCandidates 把服务端收集到的 ICE 候选补进 SDP answer：
// OBS 的 WHIP 客户端是非 trickle 的，只会读 HTTP 响应里的 SDP
func mergeCandidates(answer string, candidates []candidateLine) string {
	if len(candidates) == 0 {
		return answer
	}
	crlf := "\r\n"
	normalized := strings.ReplaceAll(answer, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	// 去掉尾部空元素，稍后统一补 CRLF
	for len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	// 找出每个 m= 段的结束位置
	var sectionEnd []int
	for i, line := range lines {
		if strings.HasPrefix(line, "m=") {
			sectionEnd = append(sectionEnd, i)
		}
	}
	insertAt := func(index int, line string) {
		if len(lines) == 0 {
			lines = append(lines, line)
			return
		}
		pos := len(lines)
		if index >= 0 && index < len(sectionEnd) {
			if index+1 < len(sectionEnd) {
				pos = sectionEnd[index+1]
			}
		}
		lines = append(lines, "")
		copy(lines[pos+1:], lines[pos:])
		lines[pos] = line
		// sectionEnd 在 pos 之后的下标整体后移
		for i := range sectionEnd {
			if sectionEnd[i] >= pos {
				sectionEnd[i]++
			}
		}
	}
	for _, candidate := range candidates {
		value := strings.TrimPrefix(strings.TrimSpace(candidate.candidate), "a=")
		if value == "" {
			continue
		}
		insertAt(candidate.sdpMLineIndex, "a="+value)
	}
	return strings.Join(lines, crlf) + crlf
}
