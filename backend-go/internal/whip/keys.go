package whip

import (
	"crypto/rand"
	"encoding/base64"
	"math/big"
)

// permit 字符集去掉了易混淆的 0 / O / I / l / 1，OBS 里手抄时最容易看错
const permitAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"

// StreamKeyLength 与旧 RTMP 推流码等长，沿用同一列与前端展示宽度
const StreamKeyLength = 8

// GenerateStreamKey 生成 8 位 permit（同时作为 WHIP URL 路径里的公开标识）
func GenerateStreamKey() string {
	out := make([]byte, StreamKeyLength)
	limit := big.NewInt(int64(len(permitAlphabet)))
	for i := range out {
		n, err := rand.Int(rand.Reader, limit)
		if err != nil {
			panic("无法生成安全推流密钥")
		}
		out[i] = permitAlphabet[n.Int64()]
	}
	return string(out)
}

// generateToken 生成 Bearer 令牌；它只出现在已鉴权的配置接口与 OBS 里
func generateToken() string {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		panic("无法生成安全推流令牌")
	}
	return base64.RawURLEncoding.EncodeToString(buf)
}

// generateGeneration 生成一次推流的代际 ID，对应 Location 路径末段
func generateGeneration() string {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		panic("无法生成推流代际")
	}
	return base64.RawURLEncoding.EncodeToString(buf)
}
