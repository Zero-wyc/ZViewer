package store

import "testing"

func TestPreserveEmbyStreamQuery(t *testing.T) {
	const suffix = "/stream?movieId=42"
	cases := []struct {
		name     string
		original string
		source   string
		wantTail string
	}{
		{
			name:     "at=0 与 ms 都保留",
			original: "/api/emby/proxy?mountId=1&path=ep&at=0&ms=ms2",
			source:   "emby",
			wantTail: "&at=0&ms=ms2",
		},
		{
			name:     "jellyfin 同样保留",
			original: "/api/jellyfin/proxy?mountId=1&path=ep&at=1&ms=ms-4k",
			source:   "jellyfin",
			wantTail: "&at=1&ms=ms-4k",
		},
		{
			name:     "普通挂载源不改写",
			original: "/api/webdav/proxy?mountId=1&path=a.mkv&at=0&ms=x",
			source:   "webdav",
			wantTail: "",
		},
		{
			name:     "无参数原样",
			original: "/old.m3u8",
			source:   "emby",
			wantTail: "",
		},
	}
	for _, tc := range cases {
		base := "/api/" + tc.source + suffix
		want := base + tc.wantTail
		if got := preserveEmbyStreamQuery(base, tc.original, tc.source); got != want {
			t.Errorf("%s: got %q, want %q", tc.name, got, want)
		}
	}
}
