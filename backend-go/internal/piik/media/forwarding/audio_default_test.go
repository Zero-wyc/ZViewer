package forwarding

import "testing"

// 浏览器（Chrome / Firefox / Safari）的 answer 里 Opus 只写
// `minptime=10;useinbandfec=1`，不带 maxaveragebitrate。这是标准做法：
// 不声明表示按 RFC 7587 §6.1 的缺省上限（全带立体声 64 kbps），不是零。
const browserAnswerSDP = `v=0
o=- 1 2 IN IP4 127.0.0.1
s=-
t=0 0
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=rtpmap:111 opus/48000/2
a=fmtp:111 minptime=10;useinbandfec=1
`

// 屏幕声按 64 kbps 发布时，浏览器不写上限也必须放行——以前这里把缺省当 0，
// 中继因此在 SDP 协商阶段直接失败，观众端表现为「切了中继还是黑屏」。
func TestBrowserAnswerWithoutExplicitLimitCarriesScreenAudio(t *testing.T) {
	if err := CheckAudioReceiveLimit(browserAnswerSDP, DefaultOpusReceiveLimit); err != nil {
		t.Fatalf("浏览器常规 answer 被拒绝: %v", err)
	}
}

// 反过来：拿协议上限（510 kbps）当音源码率去要求接收端，就必然失败。
// 这条锁住调用方的义务——ceiling 必须传这一路音源实际会用的码率。
func TestProtocolCeilingRejectsBrowserDefault(t *testing.T) {
	if err := CheckAudioReceiveLimit(browserAnswerSDP, 510_000); err == nil {
		t.Fatal("用 510 kbps 作为音源码率时应当判定接收端带不动")
	}
}

// 显式声明的低上限仍然要判出来：接收端说了只要 32 kbps，就不能假装没看见。
func TestExplicitLowerLimitStillRejected(t *testing.T) {
	answer := `v=0
o=- 1 2 IN IP4 127.0.0.1
s=-
t=0 0
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=rtpmap:111 opus/48000/2
a=fmtp:111 minptime=10;maxaveragebitrate=32000
`
	if err := CheckAudioReceiveLimit(answer, DefaultOpusReceiveLimit); err == nil {
		t.Fatal("显式 32 kbps 的接收端应当被判为带不动 64 kbps 音源")
	}
}
