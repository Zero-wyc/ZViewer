package netproxy

import (
	"testing"
)

func TestIsTwitchCDNSuffixes(t *testing.T) {
	cases := map[string]bool{
		"usher.ttvnw.net":                  true,
		"video-weaver.sin01.hls.ttvnw.net": true,
		"d2nvs31859zcd8.cloudfront.net":    false,
		"static-cdn.jtvnw.net":             true,
		"vod-secure.twitch.tv":             true,
		"twitch.tv":                        true,
		"nottwitch.tv.example.com":         false,
		"example.org":                      false,
		"":                                 false,
	}
	for host, want := range cases {
		if got := IsTwitchCDN(host); got != want {
			t.Errorf("IsTwitchCDN(%q)=%v want=%v", host, got, want)
		}
	}
}

func TestRememberTwitchCDNLearnsCloudFrontDistribution(t *testing.T) {
	ForgetTwitchCDN()
	defer ForgetTwitchCDN()

	// 往期直播的分片主机不在 twitch 后缀里，必须靠清单学习
	const host = "d2nvs31859zcd8.cloudfront.net"
	if IsTwitchCDN(host) {
		t.Fatal("学习前不该命中")
	}
	RememberTwitchCDN(host)
	if !IsTwitchCDN(host) {
		t.Fatal("登记后应命中")
	}
	// 大小写与端口容错：调用方只传主机名，这里仍做归一
	RememberTwitchCDN("D2NVS31859ZCD8.CloudFront.NET")
	if !IsTwitchCDN(host) {
		t.Fatal("登记不应被大小写影响")
	}
}

func TestCollectCDNHosts(t *testing.T) {
	ForgetTwitchCDN()
	defer ForgetTwitchCDN()

	manifest := "#EXTM3U\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1280x720\n" +
		"https://d1m7jfoe9zdc1j.cloudfront.net/abc/720p30/index-dvr.m3u8\n" +
		"#EXT-X-KEY:METHOD=AES-128,URI=\"https://vod-secure.twitch.tv/key.bin\"\n" +
		"#EXT-X-MAP:URI=\"https://d1m7jfoe9zdc1j.cloudfront.net/abc/init.mp4\"\n"
	CollectCDNHosts(manifest)

	if !IsTwitchCDN("d1m7jfoe9zdc1j.cloudfront.net") {
		t.Error("裸 URI 行里的主机应被登记")
	}
	if !IsTwitchCDN("vod-secure.twitch.tv") {
		t.Error("URI 属性里的主机应被登记")
	}
}

func TestRememberTwitchCDNHostLimit(t *testing.T) {
	ForgetTwitchCDN()
	defer ForgetTwitchCDN()

	// 超过上限后不再增长，避免异常清单把内存撑大
	for i := 0; i <= learnedCDNHostLimit+10; i++ {
		RememberTwitchCDN(hostName(i))
	}
	if got := len(KnownTwitchCDNHosts()); got != learnedCDNHostLimit {
		t.Fatalf("学习表长度=%d want=%d", got, learnedCDNHostLimit)
	}
}

func hostName(i int) string {
	return "cdn" + itoa(i) + ".example.net"
}

func itoa(v int) string {
	if v == 0 {
		return "0"
	}
	var buf [12]byte
	pos := len(buf)
	for v > 0 {
		pos--
		buf[pos] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[pos:])
}
