package protocol

import (
	"encoding/json"
	"testing"
)

func TestSfuMediaAdmitsAV1(t *testing.T) {
	payload := []byte(`{"codec":"av1","layers":[{"rid":"","width":1920,"height":1080,"bitrate":4000000}],"audio":true,"audioBitrate":64000}`)
	var media SfuMedia
	if err := json.Unmarshal(payload, &media); err != nil {
		t.Fatalf("AV1 publication rejected: %v", err)
	}
	if media.Codec != "av1" || len(media.Layers) != 1 || !media.Audio {
		t.Fatalf("AV1 publication decoded into %+v", media)
	}
}

func TestSfuMediaRejectsUnknownVideoCodec(t *testing.T) {
	for _, codec := range []string{"vp9", "av01", "AV1", "", "h265"} {
		payload := []byte(`{"codec":"` + codec + `","layers":[{"rid":"","width":1920,"height":1080,"bitrate":4000000}],"audio":false,"audioBitrate":0}`)
		var media SfuMedia
		if err := json.Unmarshal(payload, &media); err == nil {
			t.Fatalf("codec %q was admitted", codec)
		}
	}
}
