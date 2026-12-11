package main

import "testing"

// 页面「捕获设置」能把 fps/宽度/质量传下来，越界的值必须夹回安全范围：
// 否则一个手滑的 4K@60 就能把分辨率和带宽打满。
func TestCaptureOptions(t *testing.T) {
	cases := []struct {
		name string
		in   CaptureOptions
		want [3]int
	}{
		{"zero uses defaults", CaptureOptions{}, [3]int{captureFPS, captureMaxWidth, captureQuality}},
		{"negative uses defaults", CaptureOptions{FPS: -5, MaxWidth: -1, Quality: -8}, [3]int{captureFPS, captureMaxWidth, captureQuality}},
		{"in range kept", CaptureOptions{FPS: 12, MaxWidth: 1600, Quality: 85}, [3]int{12, 1600, 85}},
		{"too small clamped up", CaptureOptions{FPS: 1, MaxWidth: 100, Quality: 10}, [3]int{5, 320, 30}},
		{"60 fps kept", CaptureOptions{FPS: 60, MaxWidth: 1280, Quality: 70}, [3]int{60, 1280, 70}},
		{"too large clamped down", CaptureOptions{FPS: 144, MaxWidth: 8000, Quality: 100}, [3]int{60, 3840, 95}},
	}
	for _, tc := range cases {
		got := captureOptions(tc.in)
		if got.FPS != tc.want[0] || got.MaxWidth != tc.want[1] || got.Quality != tc.want[2] {
			t.Fatalf("%s: got fps=%d width=%d quality=%d, want %v", tc.name, got.FPS, got.MaxWidth, got.Quality, tc.want)
		}
	}
}
