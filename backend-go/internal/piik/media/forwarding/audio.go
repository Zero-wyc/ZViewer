package forwarding

import (
	"errors"
	"strconv"
	"strings"

	"github.com/pion/sdp/v3"
)

// DefaultOpusReceiveLimit 是 answer 未声明 maxaveragebitrate 时的接收上限。
//
// RFC 7587 §6.1：该参数缺省时取「对应模式与 maxplaybackrate 的推荐值」，
// 既不是 0，也不是无限。浏览器默认协商全带立体声，对应推荐区间的低端是
// 64 kbit/s。把缺省当成 0 会让**每一条浏览器 answer** 都被判成「带不动
// 共享音源」——中继在 SDP 协商阶段就失败，观众直接黑屏。
const DefaultOpusReceiveLimit = 64_000

// CheckAudioReceiveLimit admits unchanged Opus forwarding. A receiver may not
// lower the shared source or its siblings. An omitted maxaveragebitrate is the
// RFC 7587 default ceiling, not an unrestricted rate and not zero.
//
// sourceCeiling 必须传**这一路音源实际会用的码率**：传协议上限（510 kbps）
// 会把所有只接受缺省 64 kbps 的浏览器判死，而它们完全带得动 64 kbps 的
// 屏幕声。
func CheckAudioReceiveLimit(description string, sourceCeiling int) error {
	var session sdp.SessionDescription
	if err := session.Unmarshal([]byte(description)); err != nil {
		return err
	}
	for _, media := range session.MediaDescriptions {
		if media.MediaName.Media != "audio" || media.MediaName.Port.Value == 0 {
			continue
		}
		for _, format := range media.MediaName.Formats {
			payload, err := strconv.ParseUint(format, 10, 8)
			if err != nil {
				continue
			}
			codec, err := session.GetCodecForPayloadType(uint8(payload))
			if err != nil || !strings.EqualFold(codec.Name, "opus") {
				continue
			}
			receiveLimit := 0
			for _, parameter := range strings.Split(codec.Fmtp, ";") {
				name, value, found := strings.Cut(parameter, "=")
				if !strings.EqualFold(strings.TrimSpace(name), "maxaveragebitrate") {
					continue
				}
				limit, err := strconv.Atoi(strings.TrimSpace(value))
				if !found || err != nil || limit < 6_000 || limit > 510_000 {
					continue // RFC 7587: ignore invalid preferences.
				}
				if receiveLimit == 0 || limit < receiveLimit {
					receiveLimit = limit
				}
			}
			if receiveLimit == 0 {
				// 未声明：按 RFC 7587 §6.1 的缺省值，不按「零码率」处理。
				receiveLimit = DefaultOpusReceiveLimit
			}
			if receiveLimit < sourceCeiling {
				return errors.New("receiver audio bitrate limit cannot carry the shared Opus source")
			}
		}
	}
	return nil
}
