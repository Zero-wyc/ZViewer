package controller

// EasyShare：把本机 EasyTier 入网参数加密后发布到 ESA 边缘函数（参数分发，不中转流量）。
//
// 设计要点（协议见 ZViewerESA/KEYS.md）：
//   - 提取码是 6 位 Base58（大小写敏感，至少含 1 个数字与 1 个字母），只在桌面端与观众之间传递；
//     云函数只认识 id = SHA-256(code)[:24] 与密文，因此提取码格式变化不影响云函数。
//   - 每个用户一份固定提取码 + 发布摘要（digest = SHA-256(稳定字段 JSON)）：
//     参数没变 → 0 请求；凭据变化 → 换新提取码并写一次 PUT。不续期、不删除、不过期。
//   - 写入前绝不对将要写入的 id 发 GET（包括“查撞码”）：
//     ESA EdgeKV 会把边缘节点读到的值（含 404）缓存在本地，写入中心存储后不会立刻让边缘缓存失效。
//     先 GET 再 PUT 同一个 id，会在最长数分钟内都读到旧的 404/旧值；因此发布只做一次 PUT，
//     由 PUT 204 判定成功，不阻塞读回。提取端（CLI）遇到 404 自己重试即可。
//   - 写密钥内嵌在客户端（混淆存放，见 easyshare_key.go），不进配置、不进快照、不进日志。

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	// easyShareAlphabet 是提取码字符集（Base58，去掉易混淆的 0 O I l）。
	easyShareAlphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
	easyShareCodeLen  = 6
	// DefaultEasyShareEndpoint 是参数分发的默认服务地址（自建可改）。
	DefaultEasyShareEndpoint = "https://api.zviewer.zero251.xyz"
	easyShareHKDFInfo        = "zviewer-easyshare-v1"
	easyShareProtocolVersion = 1
	// easyShareRetryGap 是发布失败后的冷却时间，避免心跳每 20 秒反复写云端。
	easyShareRetryGap = 60 * time.Second
	easyShareHTTPGap  = 15 * time.Second
)

// EasyShareConfig 是随 settings.json 持久化的非敏感配置。
type EasyShareConfig struct {
	Enabled         bool   `json:"enabled"`
	Endpoint        string `json:"endpoint"`
	Code            string `json:"code"`
	PublishedDigest string `json:"publishedDigest"`
}

// DefaultEasyShareConfig 默认关闭，endpoint 预填官方分发服务地址。
func DefaultEasyShareConfig() EasyShareConfig {
	return EasyShareConfig{Endpoint: DefaultEasyShareEndpoint}
}

// EasyShareSnapshot 是给界面看的分享状态（不含写密钥）。
type EasyShareSnapshot struct {
	Enabled       bool   `json:"enabled"`
	Endpoint      string `json:"endpoint"`
	Code          string `json:"code"`
	Link          string `json:"link"`
	Status        string `json:"status"`
	Error         string `json:"error,omitempty"`
	LastPublishAt string `json:"lastPublishAt,omitempty"`
	SecretSaved   bool   `json:"secretSaved"`
}

// easySharePayload 是加密后放进 KV 的明文；字段顺序即规范化 JSON 顺序，不要随意调整。
type easySharePayload struct {
	V             int      `json:"v"`
	NetworkName   string   `json:"networkName"`
	NetworkSecret string   `json:"networkSecret"`
	Peers         []string `json:"peers"`
	HostVirtualIP string   `json:"hostVirtualIP"`
	HostPort      int      `json:"hostPort"`
	Scheme        string   `json:"scheme"`
	AccessURL     string   `json:"accessURL"`
	Iat           int64    `json:"iat"`
}

// easyShareStable 是不含 iat 的发布摘要输入；与 easySharePayload 前 8 个字段完全同序。
type easyShareStable struct {
	V             int      `json:"v"`
	NetworkName   string   `json:"networkName"`
	NetworkSecret string   `json:"networkSecret"`
	Peers         []string `json:"peers"`
	HostVirtualIP string   `json:"hostVirtualIP"`
	HostPort      int      `json:"hostPort"`
	Scheme        string   `json:"scheme"`
	AccessURL     string   `json:"accessURL"`
}

// NormalizeEasyShareCode 规范化提取码输入：去掉空白与短横线，大小写保持原样。
func NormalizeEasyShareCode(raw string) (string, error) {
	cleaned := strings.Map(func(r rune) rune {
		switch r {
		case '-', ' ', '\t', '\r', '\n', '　':
			return -1
		}
		return r
	}, strings.TrimSpace(raw))
	if len(cleaned) != easyShareCodeLen {
		return "", errors.New("提取码需要 6 位字母数字")
	}
	for i := 0; i < len(cleaned); i++ {
		if strings.IndexByte(easyShareAlphabet, cleaned[i]) < 0 {
			return "", errors.New("提取码包含无效字符")
		}
	}
	return cleaned, nil
}

// EasyShareID 返回提取码对应的记录 id（SHA-256 前 12 字节的小写十六进制）。
func EasyShareID(code string) string {
	sum := sha256.Sum256([]byte(code))
	return hex.EncodeToString(sum[:12])
}

// generateEasyShareCode 用加密随机数生成 6 位 Base58 提取码，且至少含 1 个数字与 1 个字母。
func generateEasyShareCode() (string, error) {
	buf := make([]byte, easyShareCodeLen)
	for {
		filled := 0
		for filled < easyShareCodeLen {
			random := make([]byte, 16)
			if _, err := rand.Read(random); err != nil {
				return "", err
			}
			for _, b := range random {
				// 拒绝采样避免取模偏差：256 = 58*4 + 24，只接受 < 232 的字节。
				if int(b) >= 256-(256%len(easyShareAlphabet)) {
					continue
				}
				buf[filled] = easyShareAlphabet[int(b)%len(easyShareAlphabet)]
				filled++
				if filled == easyShareCodeLen {
					break
				}
			}
		}
		code := string(buf)
		hasDigit, hasLetter := false, false
		for i := 0; i < len(code); i++ {
			if code[i] >= '1' && code[i] <= '9' {
				hasDigit = true
			} else {
				hasLetter = true
			}
		}
		if hasDigit && hasLetter {
			return code, nil
		}
	}
}

// easyShareHKDF 实现 RFC 5869 的 HKDF-SHA256（不引第三方依赖，桌面端与 CLI 过程一致）。
func easyShareHKDF(ikm, salt []byte, info string, length int) []byte {
	extract := hmac.New(sha256.New, salt)
	extract.Write(ikm)
	prk := extract.Sum(nil)
	out := make([]byte, 0, length+sha256.Size)
	var prev []byte
	for counter := byte(1); len(out) < length; counter++ {
		expand := hmac.New(sha256.New, prk)
		expand.Write(prev)
		expand.Write([]byte(info))
		expand.Write([]byte{counter})
		prev = expand.Sum(nil)
		out = append(out, prev...)
	}
	return out[:length]
}

// EasyShareKey 派生 AES-256-GCM 密钥（调试与单测可见，正常只用 Encrypt/Decrypt）。
func EasyShareKey(code string) []byte {
	id := EasyShareID(code)
	return easyShareHKDF([]byte(code), []byte(id), easyShareHKDFInfo, 32)
}

// easyShareAAD 是绑定 id 的附加认证数据。
func easyShareAAD(id string) []byte { return []byte("v1|" + id) }

// easyShareDigest 计算稳定字段的摘要，用来判断「参数没变」。
func easyShareDigest(payload easySharePayload) string {
	raw, _ := json.Marshal(payload.stable())
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (p easySharePayload) stable() easyShareStable {
	peers := p.Peers
	if peers == nil {
		peers = []string{}
	}
	return easyShareStable{
		V: p.V, NetworkName: p.NetworkName, NetworkSecret: p.NetworkSecret,
		Peers: peers, HostVirtualIP: p.HostVirtualIP, HostPort: p.HostPort,
		Scheme: p.Scheme, AccessURL: p.AccessURL,
	}
}

// encryptEasyShare 加密入网参数；nonce 为空时随机生成 12 字节（测试向量传入固定值）。
func encryptEasyShare(code string, payload easySharePayload, nonce []byte) (string, error) {
	id := EasyShareID(code)
	if payload.V == 0 {
		payload.V = easyShareProtocolVersion
	}
	if payload.Peers == nil {
		payload.Peers = []string{}
	}
	plain, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(EasyShareKey(code))
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if nonce == nil {
		nonce = make([]byte, gcm.NonceSize())
		if _, err := rand.Read(nonce); err != nil {
			return "", err
		}
	}
	sealed := gcm.Seal(nil, nonce, plain, easyShareAAD(id))
	token := make([]byte, 0, len(nonce)+len(sealed))
	token = append(token, nonce...)
	token = append(token, sealed...)
	return base64.RawURLEncoding.EncodeToString(token), nil
}

// decryptEasyShare 解密记录（桌面端撞码校验与单测用；CLI 有独立的同协议实现）。
func decryptEasyShare(code, token string) (easySharePayload, error) {
	var payload easySharePayload
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(token))
	if err != nil {
		return payload, errors.New("密文格式错误")
	}
	block, err := aes.NewCipher(EasyShareKey(code))
	if err != nil {
		return payload, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return payload, err
	}
	if len(raw) < gcm.NonceSize()+gcm.Overhead() {
		return payload, errors.New("密文长度错误")
	}
	nonce, sealed := raw[:gcm.NonceSize()], raw[gcm.NonceSize():]
	plain, err := gcm.Open(nil, nonce, sealed, easyShareAAD(EasyShareID(code)))
	if err != nil {
		return payload, errors.New("密文校验失败")
	}
	if err := json.Unmarshal(plain, &payload); err != nil {
		return payload, errors.New("明文格式错误")
	}
	if payload.V != easyShareProtocolVersion {
		return payload, errors.New("版本不支持")
	}
	return payload, nil
}

// easyShareSignature 生成 PUT 写入签名。
func easyShareSignature(secret, method, path string, ts int64, body []byte) string {
	bodySum := sha256.Sum256(body)
	mac := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(mac, "%s\n%s\n%d\n%x", method, path, ts, bodySum)
	return hex.EncodeToString(mac.Sum(nil))
}

// NormalizeEasyShareEndpoint 规范化并校验分发服务地址（只接受协议+域名，不带路径）。
func NormalizeEasyShareEndpoint(raw string) (string, error) {
	text := strings.TrimRight(strings.TrimSpace(raw), "/")
	if text == "" {
		return DefaultEasyShareEndpoint, nil
	}
	parsed, err := url.Parse(text)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "https" && parsed.Scheme != "http") {
		return "", errors.New("分享服务地址无效，需要形如 https://api.example.com 的地址")
	}
	if parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || (parsed.Path != "" && parsed.Path != "/") {
		return "", errors.New("分享服务地址只填协议与域名，例如 https://api.example.com")
	}
	if !IsHostname(parsed.Hostname()) {
		return "", errors.New("分享服务地址无效，需要形如 https://api.example.com 的地址")
	}
	return parsed.Scheme + "://" + parsed.Host, nil
}

// normalizeEasyShareConfig 校验并归一化 easyShare 配置段。
func normalizeEasyShareConfig(base map[string]any, meshSecretPresent bool) (EasyShareConfig, error) {
	target := DefaultEasyShareConfig()
	if raw, exists := base["enabled"]; exists {
		if flag, ok := raw.(bool); ok {
			target.Enabled = flag
		}
	}
	if raw, exists := base["endpoint"]; exists {
		text, ok := raw.(string)
		if !ok {
			return target, errors.New("分享服务地址无效")
		}
		endpoint, err := NormalizeEasyShareEndpoint(text)
		if err != nil {
			return target, err
		}
		target.Endpoint = endpoint
	}
	if raw, exists := base["code"]; exists {
		text, ok := raw.(string)
		if !ok {
			return target, errors.New("提取码格式无效")
		}
		if strings.TrimSpace(text) != "" {
			normalized, err := NormalizeEasyShareCode(text)
			if err != nil {
				return target, err
			}
			target.Code = normalized
		}
	}
	if raw, exists := base["publishedDigest"]; exists {
		text, ok := raw.(string)
		if !ok || (text != "" && !isHexDigest(text)) {
			return target, errors.New("发布摘要格式无效")
		}
		target.PublishedDigest = strings.ToLower(text)
	}
	_ = meshSecretPresent
	return target, nil
}

func isHexDigest(text string) bool {
	if len(text) != 64 {
		return false
	}
	_, err := hex.DecodeString(text)
	return err == nil
}

func validateEasyShareWriteSecret(secret string) error {
	if !isHexDigest(secret) {
		return errors.New("写密钥需要是 64 位十六进制字符串")
	}
	return nil
}

// EasyShareSnapshot 汇总当前分享状态。
func (c *Controller) EasyShareSnapshot() EasyShareSnapshot {
	cfg := c.store.Value.EasyShare
	out := EasyShareSnapshot{
		Enabled:     cfg.Enabled,
		Endpoint:    cfg.Endpoint,
		Code:        cfg.Code,
		SecretSaved: embeddedEasyShareWriteSecret() != "",
	}
	if cfg.Code != "" {
		out.Link = strings.TrimRight(cfg.Endpoint, "/") + "/#" + cfg.Code
	}
	c.easyShareStateMu.RLock()
	status, errText, lastAt := c.easyShareStatus, c.easyShareErr, c.easyShareLastAt
	c.easyShareStateMu.RUnlock()
	switch {
	case !cfg.Enabled:
		status = "disabled"
	case status == "":
		if cfg.Code != "" && cfg.PublishedDigest != "" {
			status = "ready"
		} else {
			status = "idle"
		}
	}
	out.Status = status
	out.Error = errText
	out.LastPublishAt = lastAt
	return out
}

func (c *Controller) setEasyShareState(status, errText, lastAt string) {
	c.easyShareStateMu.Lock()
	if status != "" {
		c.easyShareStatus = status
	}
	c.easyShareErr = errText
	if lastAt != "" {
		c.easyShareLastAt = lastAt
	}
	c.easyShareStateMu.Unlock()
}

// SaveEasyShare 保存分发服务地址并启用分享；写密钥已内嵌（参数仅为兼容旧调用保留并忽略）。
func (c *Controller) SaveEasyShare(endpoint, _ string) (any, error) {
	patch := map[string]any{"enabled": true}
	if strings.TrimSpace(endpoint) != "" {
		normalized, err := NormalizeEasyShareEndpoint(endpoint)
		if err != nil {
			return nil, err
		}
		patch["endpoint"] = normalized
	}
	if _, err := c.store.SaveEasyShare(patch, nil); err != nil {
		return nil, err
	}
	c.easyShareStateMu.Lock()
	c.easyShareStatus = ""
	c.easyShareErr = ""
	c.easyShareStateMu.Unlock()
	go c.syncEasytierHint()
	return c.EasyShareSnapshot(), nil
}

// easytierHintToPayload 把上报给后端的提示转成分享明文；未就绪时 ok=false。
func easytierHintToPayload(hint easytierHintPayload) (easySharePayload, bool) {
	if !hint.Ready {
		return easySharePayload{}, false
	}
	if strings.TrimSpace(hint.NetworkName) == "" || hint.NetworkSecret == "" ||
		strings.TrimSpace(hint.HostVirtualIP) == "" || hint.HostPort <= 0 || hint.HostPort > 65535 {
		return easySharePayload{}, false
	}
	scheme := strings.ToLower(strings.TrimSpace(hint.Scheme))
	if scheme != "http" && scheme != "https" {
		scheme = "http"
	}
	peers := append([]string{}, hint.Peers...)
	if peers == nil {
		peers = []string{}
	}
	access := strings.TrimSpace(hint.AccessURL)
	if access == "" {
		access = fmt.Sprintf("%s://%s:%d/", scheme, hint.HostVirtualIP, hint.HostPort)
	}
	return easySharePayload{
		V: easyShareProtocolVersion, NetworkName: hint.NetworkName, NetworkSecret: hint.NetworkSecret,
		Peers: peers, HostVirtualIP: hint.HostVirtualIP, HostPort: hint.HostPort,
		Scheme: scheme, AccessURL: access,
	}, true
}

func easyShareHTTPClient() *http.Client {
	return &http.Client{Timeout: easyShareHTTPGap}
}

// EasyShare 访问地址回退：endpoint 写 https 时若 TLS/连接失败（证书未签发、HTTPS 端口不可达等），
// 自动尝试同主机的 http（默认端口 80；显式非 443 端口保持原端口）。
// 成功的访问基础地址按进程缓存，后续请求直接使用，避免每次先失败一次。
var (
	easyShareBaseMu    sync.Mutex
	easyShareBaseCache = map[string]string{}
)

// easyShareCandidates 返回 endpoint 的尝试顺序：原始地址在前，https 不可用时再试 http。
func easyShareCandidates(endpoint string) []string {
	base := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	parsed, err := url.Parse(base)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return []string{base}
	}
	host := parsed.Hostname()
	port := parsed.Port()
	fallback := "http://" + host
	if port != "" && port != "443" {
		fallback = "http://" + net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		fallback = "http://[" + host + "]"
	}
	if fallback == base {
		return []string{base}
	}
	return []string{base, fallback}
}

func easyShareRequestBases(endpoint string) []string {
	key := strings.TrimRight(endpoint, "/")
	easyShareBaseMu.Lock()
	cached := easyShareBaseCache[key]
	easyShareBaseMu.Unlock()
	if cached != "" {
		return []string{cached}
	}
	return easyShareCandidates(key)
}

func rememberEasyShareBase(endpoint, base string) {
	easyShareBaseMu.Lock()
	easyShareBaseCache[strings.TrimRight(endpoint, "/")] = strings.TrimRight(base, "/")
	easyShareBaseMu.Unlock()
}

func forgetEasyShareBase(endpoint string) {
	easyShareBaseMu.Lock()
	delete(easyShareBaseCache, strings.TrimRight(endpoint, "/"))
	easyShareBaseMu.Unlock()
}

// easyShareDo 按候选地址执行请求：有缓存地址时优先用缓存；否则按 https → http 顺序尝试。
func easyShareDo(client *http.Client, endpoint string, build func(base string) (*http.Request, error)) (*http.Response, string, error) {
	var lastErr error
	for _, base := range easyShareRequestBases(endpoint) {
		request, err := build(base)
		if err != nil {
			return nil, "", err
		}
		response, err := client.Do(request)
		if err != nil {
			lastErr = err
			continue
		}
		rememberEasyShareBase(endpoint, base)
		return response, base, nil
	}
	forgetEasyShareBase(endpoint)
	if lastErr == nil {
		lastErr = errors.New("分享服务地址无效")
	}
	return nil, "", lastErr
}

// putEasyShareRecord 签名写入一条记录（HTTPS 不可用时自动回退 HTTP）。
func putEasyShareRecord(client *http.Client, endpoint, writeSecret, id, token string) error {
	body, err := json.Marshal(struct {
		Ct string `json:"ct"`
	}{Ct: token})
	if err != nil {
		return err
	}
	path := "/v1/links/" + id
	ts := time.Now().Unix()
	sig := easyShareSignature(writeSecret, http.MethodPut, path, ts, body)
	response, _, err := easyShareDo(client, endpoint, func(base string) (*http.Request, error) {
		request, err := http.NewRequest(http.MethodPut, base+path, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-ZV-Ts", fmt.Sprintf("%d", ts))
		request.Header.Set("X-ZV-Sig", sig)
		return request, nil
	})
	if err != nil {
		return err
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4<<10))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("分享服务拒绝写入（HTTP %d）", response.StatusCode)
	}
	return nil
}

// chooseEasyShareCode 选出要发布的提取码：摘要完全一致才复用旧码；否则生成新码。
// 这里故意不对新码发 GET 查撞码——一旦边缘节点缓存了 404，随后对同一 id 的 PUT 写入
// 在缓存过期前都读不到（见文件头说明）。58^6 的空间下随机撞码概率可忽略。
func chooseEasyShareCode(current EasyShareConfig, digest string) (string, error) {
	if current.Code != "" && current.PublishedDigest == digest {
		return NormalizeEasyShareCode(current.Code)
	}
	return generateEasyShareCode()
}

// tryPublishEasyShare 幂等发布入网参数：参数没变时 0 请求。
func (c *Controller) tryPublishEasyShare(hint easytierHintPayload) {
	payload, ok := easytierHintToPayload(hint)
	if !ok {
		return
	}
	cfg := c.store.Value.EasyShare
	if !cfg.Enabled || strings.TrimSpace(cfg.Endpoint) == "" {
		return
	}
	digest := easyShareDigest(payload)

	c.easySharePublishMu.Lock()
	defer c.easySharePublishMu.Unlock()

	// 拿到锁后重新读配置，避免与界面保存并发时用旧值。
	cfg = c.store.Value.EasyShare
	if !cfg.Enabled {
		return
	}
	if cfg.PublishedDigest == digest && cfg.Code != "" {
		c.setEasyShareState("ready", "", "")
		return
	}
	c.easyShareStateMu.RLock()
	retryAt := c.easyShareRetryAt
	c.easyShareStateMu.RUnlock()
	if time.Now().Before(retryAt) {
		return
	}
	writeSecret := embeddedEasyShareWriteSecret()
	if writeSecret == "" {
		c.failEasyShare("内置写密钥缺失")
		return
	}

	client := easyShareHTTPClient()
	code, err := chooseEasyShareCode(cfg, digest)
	if err != nil {
		c.failEasyShare(err.Error())
		return
	}
	c.setEasyShareState("publishing", "", "")
	c.emit()

	payload.Iat = time.Now().Unix()
	token, err := encryptEasyShare(code, payload, nil)
	if err != nil {
		c.failEasyShare("加密入网参数失败：" + err.Error())
		return
	}
	id := EasyShareID(code)
	if err := putEasyShareRecord(client, cfg.Endpoint, writeSecret, id, token); err != nil {
		c.failEasyShare(err.Error())
		return
	}
	// PUT 返回 2xx 即视为发布成功：不做读回阻塞确认（ESA EdgeKV 边缘读缓存可能让读回在
	// 数分钟内仍返回旧 404/旧值，之前正是因此误报「读回确认超时」并把已写入的码丢弃）。

	if _, err := c.store.SaveEasyShare(map[string]any{"code": code, "publishedDigest": digest}, nil); err != nil {
		c.failEasyShare("保存分享状态失败：" + err.Error())
		return
	}
	c.easyShareStateMu.Lock()
	c.easyShareStatus = "ready"
	c.easyShareErr = ""
	c.easyShareLastAt = time.Now().Format(time.RFC3339)
	c.easyShareRetryAt = time.Time{}
	c.easyShareStateMu.Unlock()
	c.log("EasyShare 提取码已就绪", "mesh", "INFO")
	c.emit()
}

// failEasyShare 记录错误并进入冷却，下次触发（心跳/参数变化）再重试。
func (c *Controller) failEasyShare(message string) {
	c.easyShareStateMu.Lock()
	c.easyShareStatus = "error"
	c.easyShareErr = message
	c.easyShareRetryAt = time.Now().Add(easyShareRetryGap)
	c.easyShareStateMu.Unlock()
	c.log("EasyShare 发布失败："+message, "mesh", "WARN")
	c.emit()
}

// easyShareRevokeToken 生成覆盖旧记录的占位密文：满足云端 CT_RE，但旧提取码解不出合法参数。
func easyShareRevokeToken() (string, error) {
	buf := make([]byte, 48)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// RotateEasyShare 手动生成新的提取码：作废旧码在云端的记录、清空已发布状态，并尽快发布新码。
// 旧码对应记录被覆盖为无法解密的占位密文；受 EdgeKV 边缘读缓存影响，旧码在已缓存旧值的节点上
// 可能要到缓存过期/同步完成（最迟约 300 秒）才彻底失效。
func (c *Controller) RotateEasyShare() (any, error) {
	cfg := c.store.Value.EasyShare
	if !cfg.Enabled {
		return nil, errors.New("请先保存分享设置")
	}
	c.easySharePublishMu.Lock()
	if cfg.Code != "" && strings.TrimSpace(cfg.Endpoint) != "" {
		if token, err := easyShareRevokeToken(); err == nil {
			client := &http.Client{Timeout: 5 * time.Second}
			if err := putEasyShareRecord(client, cfg.Endpoint, embeddedEasyShareWriteSecret(), EasyShareID(cfg.Code), token); err != nil {
				c.log("EasyShare 旧提取码作废失败："+err.Error(), "mesh", "WARN")
			}
		}
	}
	if _, err := c.store.SaveEasyShare(map[string]any{"code": "", "publishedDigest": ""}, nil); err != nil {
		c.easySharePublishMu.Unlock()
		return nil, err
	}
	c.easyShareStateMu.Lock()
	c.easyShareStatus = "idle"
	c.easyShareErr = ""
	c.easyShareRetryAt = time.Time{}
	c.easyShareStateMu.Unlock()
	c.easySharePublishMu.Unlock()
	go c.syncEasytierHint()
	return c.EasyShareSnapshot(), nil
}
