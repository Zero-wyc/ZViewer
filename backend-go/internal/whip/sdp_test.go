package whip

import (
	"strings"
	"testing"
)

func TestNormalizeOfferSDPMatchesPionRequirement(t *testing.T) {
	raw := "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 106\r\na=rtpmap:106 H264/90000"
	got := normalizeOfferSDP(raw)
	if !strings.HasSuffix(got, "\r\n") {
		t.Fatalf("归一化后的 offer 必须以 CRLF 结尾，实际 %q", got[len(got)-4:])
	}
	if strings.Contains(got, "\n\r") || strings.Contains(got, "\r\r") {
		t.Fatalf("归一化后的 offer 存在非法行尾：%q", got)
	}
	if again := normalizeOfferSDP(got); again != got {
		t.Fatalf("重复归一化结果不稳定：%q != %q", again, got)
	}
	if normalizeOfferSDP(" \r\n\n") != "" {
		t.Fatalf("空 offer 应归一化为空串")
	}
}

func TestMergeCandidatesInsertsPerMediaSection(t *testing.T) {
	answer := "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\nm=video 9 UDP/TLS/RTP/SAVPF 106\r\na=mid:1\r\n"
	merged := mergeCandidates(answer, []candidateLine{
		{candidate: "a=candidate:1 1 udp 2122260223 192.0.2.10 50000 typ host", sdpMid: "1", sdpMLineIndex: 1},
		{candidate: "candidate:2 1 udp 2122260223 192.0.2.10 50001 typ host", sdpMid: "0", sdpMLineIndex: 0},
	})
	if !strings.HasSuffix(merged, "\r\n") {
		t.Fatalf("answer 必须以 CRLF 结尾")
	}
	audioEnd := strings.Index(merged, "\r\nm=video")
	audio := merged[:audioEnd]
	video := merged[audioEnd:]
	if !strings.Contains(audio, "\r\na=candidate:2 ") {
		t.Fatalf("音频候选未落在音频段：%q", audio)
	}
	if !strings.Contains(video, "\r\na=candidate:1 ") {
		t.Fatalf("视频候选未落在视频段：%q", video)
	}
	if strings.Contains(audio, "a=candidate:1 ") {
		t.Fatalf("视频候选误入音频段：%q", audio)
	}
}
