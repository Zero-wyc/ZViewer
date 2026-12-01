package forwarding

import (
	"errors"
	"strconv"
	"strings"

	"github.com/pion/sdp/v3"
)

// DefaultOpusReceiveLimit 是 answer 未声明 maxaveragebitrate 时的接收上限
//
// RFC 7587 §6.1：该参数缺省时取对应模式与 maxplaybackrate 的推荐值，既不是 0 也不是无限
// 浏览器默认协商立体声，推荐区间低端为 64 kbit/s，缺省按 0 处理会让 answer 被判成带不动
const DefaultOpusReceiveLimit = 64_000

// CheckAudioReceiveLimit 校验接收端能否接住未转码的 Opus 转发
// 接收方不能把共享音源或它的兄弟轨道调低；缺省 maxaveragebitrate 是 RFC 7587 的默认上限，
// 既不等于不限速，也不等于 0
//
// sourceCeiling 必须传这一路音源实际使用的码率
// 传协议上限 510 kbps 会把只接受缺省 64 kbps 的浏览器判死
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
				// 未声明：取 RFC 7587 §6.1 的缺省值，不按零码率处理
				receiveLimit = DefaultOpusReceiveLimit
			}
			if receiveLimit < sourceCeiling {
				return errors.New("receiver audio bitrate limit cannot carry the shared Opus source")
			}
		}
	}
	return nil
}
