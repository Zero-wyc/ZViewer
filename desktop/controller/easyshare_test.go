package controller

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

type vectorFile struct {
	Code     string `json:"code"`
	ID       string `json:"id"`
	Alphabet string `json:"alphabet"`
	HKDF     struct {
		Ikms   string `json:"ikm"`
		Salt   string `json:"salt"`
		Info   string `json:"info"`
		KeyHex string `json:"keyHex"`
	} `json:"hkdf"`
	AesGcm struct {
		NonceHex  string `json:"nonceHex"`
		Aad       string `json:"aad"`
		Plaintext string `json:"plaintext"`
	} `json:"aesGcm"`
	Ciphertext       string `json:"ciphertext"`
	DigestStableJSON string `json:"digestStableJson"`
	Digest           string `json:"digest"`
	Signature        struct {
		WriteSecret string `json:"writeSecret"`
		Ts          int64  `json:"ts"`
		Path        string `json:"path"`
		Body        string `json:"body"`
		Sig         string `json:"sig"`
	} `json:"signature"`
}

type b64Cipher struct{}

func (b64Cipher) Encrypt(value string) (string, error) {
	return base64.StdEncoding.EncodeToString([]byte(value)), nil
}

func (b64Cipher) Decrypt(value string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(value)
	return string(raw), err
}

func loadVector(t *testing.T) vectorFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "easyshare_vector.json"))
	if err != nil {
		t.Fatalf("读取测试向量失败: %v", err)
	}
	var vec vectorFile
	if err := json.Unmarshal(raw, &vec); err != nil {
		t.Fatalf("解析测试向量失败: %v", err)
	}
	return vec
}

func TestEmbeddedEasyShareWriteSecret(t *testing.T) {
	secret := embeddedEasyShareWriteSecret()
	if !isHexDigest(secret) {
		t.Fatalf("内嵌写密钥应为 64 位十六进制，实际长度 %d", len(secret))
	}
	if again := embeddedEasyShareWriteSecret(); again != secret {
		t.Fatal("内嵌写密钥解码结果不稳定")
	}
	if strings.Contains(secret, "REPLACE") || strings.TrimSpace(secret) != secret {
		t.Fatal("内嵌写密钥不是有效值")
	}
}

func TestEasyShareVector(t *testing.T) {
	vec := loadVector(t)
	if got := EasyShareID(vec.Code); got != vec.ID {
		t.Fatalf("id=%s，期望 %s", got, vec.ID)
	}
	if got := hex.EncodeToString(EasyShareKey(vec.Code)); got != vec.HKDF.KeyHex {
		t.Fatalf("HKDF key=%s，期望 %s", got, vec.HKDF.KeyHex)
	}
	var payload easySharePayload
	if err := json.Unmarshal([]byte(vec.AesGcm.Plaintext), &payload); err != nil {
		t.Fatalf("解析明文失败: %v", err)
	}
	if payload.V != 1 || payload.Iat == 0 {
		t.Fatalf("明文解析异常: %+v", payload)
	}
	stableJSON, _ := json.Marshal(payload.stable())
	if string(stableJSON) != vec.DigestStableJSON {
		t.Fatalf("稳定字段 JSON=%s，期望 %s", stableJSON, vec.DigestStableJSON)
	}
	if got := easyShareDigest(payload); got != vec.Digest {
		t.Fatalf("digest=%s，期望 %s", got, vec.Digest)
	}
	nonce, _ := hex.DecodeString(vec.AesGcm.NonceHex)
	token, err := encryptEasyShare(vec.Code, payload, nonce)
	if err != nil {
		t.Fatalf("加密失败: %v", err)
	}
	if token != vec.Ciphertext {
		t.Fatalf("密文不一致:\n%s\n%s", token, vec.Ciphertext)
	}
	decoded, err := decryptEasyShare(vec.Code, vec.Ciphertext)
	if err != nil {
		t.Fatalf("解密向量失败: %v", err)
	}
	if decoded.NetworkSecret != payload.NetworkSecret || decoded.NetworkName != payload.NetworkName || decoded.HostPort != payload.HostPort {
		t.Fatalf("解密结果不一致: %+v", decoded)
	}
	sig := easyShareSignature(vec.Signature.WriteSecret, http.MethodPut, vec.Signature.Path, vec.Signature.Ts, []byte(vec.Signature.Body))
	if sig != vec.Signature.Sig {
		t.Fatalf("签名=%s，期望 %s", sig, vec.Signature.Sig)
	}
}

func TestNormalizeEasyShareCode(t *testing.T) {
	cases := []struct {
		in   string
		want string
		ok   bool
	}{
		{"Ab3K9x", "Ab3K9x", true},
		{" Ab3-K9x ", "Ab3K9x", true},
		{"Ab3 K9x", "Ab3K9x", true},
		{"ab3k9x", "ab3k9x", true},
		{"Ab3K9", "", false},
		{"Ab3K9xZ", "", false},
		{"Ab3K0x", "", false},
		{"Ab3I9x", "", false},
		{"Ab3l9x", "", false},
		{"ab3k9x", "ab3k9x", true},
	}
	for _, tc := range cases {
		got, err := NormalizeEasyShareCode(tc.in)
		if tc.ok && (err != nil || got != tc.want) {
			t.Fatalf("Normalize(%q)=%q,%v，期望 %q", tc.in, got, err, tc.want)
		}
		if !tc.ok && err == nil {
			t.Fatalf("Normalize(%q) 应报错", tc.in)
		}
	}
	if EasyShareID("Ab3K9x") == EasyShareID("ab3k9x") {
		t.Fatal("提取码应大小写敏感")
	}
}

func TestGenerateEasyShareCode(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 300; i++ {
		code, err := generateEasyShareCode()
		if err != nil {
			t.Fatalf("生成失败: %v", err)
		}
		if len(code) != easyShareCodeLen {
			t.Fatalf("长度错误: %q", code)
		}
		hasDigit, hasLetter := false, false
		for j := 0; j < len(code); j++ {
			if strings.IndexByte(easyShareAlphabet, code[j]) < 0 {
				t.Fatalf("非法字符: %q", code)
			}
			if code[j] >= '1' && code[j] <= '9' {
				hasDigit = true
			} else {
				hasLetter = true
			}
		}
		if !hasDigit || !hasLetter {
			t.Fatalf("提取码必须同时含数字与字母: %q", code)
		}
		seen[code] = true
	}
	if len(seen) < 280 {
		t.Fatalf("随机性可疑，300 次只得到 %d 个不同码", len(seen))
	}
}

func TestNormalizeEasyShareEndpoint(t *testing.T) {
	if got, err := NormalizeEasyShareEndpoint(""); err != nil || got != DefaultEasyShareEndpoint {
		t.Fatalf("空值应回退默认: %q %v", got, err)
	}
	if got, err := NormalizeEasyShareEndpoint(" https://api.example.com/ "); err != nil || got != "https://api.example.com" {
		t.Fatalf("规范化失败: %q %v", got, err)
	}
	for _, bad := range []string{"ftp://api.example.com", "https://api.example.com/path", "api.example.com", "https://api.example.com?x=1"} {
		if _, err := NormalizeEasyShareEndpoint(bad); err == nil {
			t.Fatalf("%q 应校验失败", bad)
		}
	}
}

func TestStoreEasySharePersistence(t *testing.T) {
	dir := t.TempDir()
	secret := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	store, err := NewStore(dir, dir, b64Cipher{})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	if _, err := store.SaveEasyShare(map[string]any{"enabled": true, "endpoint": "https://api.example.com"}, &secret); err != nil {
		t.Fatalf("SaveEasyShare: %v", err)
	}
	if store.Value.EasyShare.Endpoint != "https://api.example.com" || !store.Value.EasyShare.Enabled {
		t.Fatalf("配置未生效: %+v", store.Value.EasyShare)
	}
	if got, err := store.EasyShareSecret(); err != nil || got != secret {
		t.Fatalf("写密钥读取失败: %q %v", got, err)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "settings.json"))
	if strings.Contains(string(raw), secret) {
		t.Fatal("settings.json 不应出现明文写密钥")
	}
	reopened, err := NewStore(dir, dir, b64Cipher{})
	if err != nil {
		t.Fatalf("重新打开失败: %v", err)
	}
	if !reopened.HasEasyShareSecret() || reopened.Value.EasyShare.Endpoint != "https://api.example.com" {
		t.Fatalf("持久化丢失: %+v", reopened.Value.EasyShare)
	}
	if _, err := reopened.SaveEasyShare(map[string]any{}, nil); err != nil {
		t.Fatalf("留空写密钥应沿用: %v", err)
	}
	if got, _ := reopened.EasyShareSecret(); got != secret {
		t.Fatal("沿用写密钥失败")
	}
	// 非法写密钥应被拒绝
	if _, err := reopened.SaveEasyShare(map[string]any{}, func() *string { s := "short"; return &s }()); err == nil {
		t.Fatal("非法写密钥应报错")
	}
	// 合法但错误的 endpoint 应被拒绝
	if _, err := reopened.SaveEasyShare(map[string]any{"endpoint": "not-a-url"}, nil); err == nil {
		t.Fatal("非法地址应报错")
	}
}

// fakeEasyShareServer 模拟 ESA 函数：验签 PUT、GET 读回，并记录请求次数。
type fakeEasyShareServer struct {
	mu      sync.Mutex
	secret  string
	records map[string]string
	puts    int
	gets    int
	failPUT bool
	server  *httptest.Server
}

func newFakeEasyShareServer(t *testing.T, secret string) *fakeEasyShareServer {
	t.Helper()
	fake := &fakeEasyShareServer{secret: secret, records: map[string]string{}}
	fake.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/v1/links/") {
			http.NotFound(w, r)
			return
		}
		id := strings.TrimPrefix(r.URL.Path, "/v1/links/")
		switch r.Method {
		case http.MethodPut:
			fake.mu.Lock()
			fake.puts++
			fail := fake.failPUT
			fake.mu.Unlock()
			if fail {
				http.Error(w, "boom", http.StatusInternalServerError)
				return
			}
			raw, _ := io.ReadAll(r.Body)
			tsNum, _ := strconv.ParseInt(r.Header.Get("X-ZV-Ts"), 10, 64)
			if got := easyShareSignature(fake.secret, http.MethodPut, r.URL.Path, tsNum, raw); got != r.Header.Get("X-ZV-Sig") {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			var payload struct {
				Ct string `json:"ct"`
			}
			if err := json.Unmarshal(raw, &payload); err != nil || payload.Ct == "" {
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			fake.mu.Lock()
			fake.records[id] = payload.Ct
			fake.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		case http.MethodGet:
			fake.mu.Lock()
			fake.gets++
			ct, ok := fake.records[id]
			fake.mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte(ct))
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	t.Cleanup(fake.server.Close)
	return fake
}

func (f *fakeEasyShareServer) counts() (int, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.puts, f.gets
}

func newEasyShareTestController(t *testing.T, endpoint, secret string) *Controller {
	t.Helper()
	dir := t.TempDir()
	store, err := NewStore(dir, dir, b64Cipher{})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	if _, err := store.SaveEasyShare(map[string]any{"enabled": true, "endpoint": endpoint}, &secret); err != nil {
		t.Fatalf("SaveEasyShare: %v", err)
	}
	return &Controller{dir: dir, store: store, events: []Event{}, onUpdate: nil}
}

func testEasyShareHint() easytierHintPayload {
	return easytierHintPayload{
		Ready: true, NetworkName: "zviewer-home", NetworkSecret: "0123456789abcdef0123456789abcdef",
		Peers: []string{"tcp://192.168.1.10:11010"}, HostVirtualIP: "10.126.126.7",
		HostPort: 3333, Scheme: "https", AccessURL: "https://10.126.126.7:3333/",
	}
}

func TestPublishEasyShareFlow(t *testing.T) {
	secret := embeddedEasyShareWriteSecret()
	fake := newFakeEasyShareServer(t, secret)
	c := newEasyShareTestController(t, fake.server.URL, secret)
	hint := testEasyShareHint()

	c.tryPublishEasyShare(hint)
	puts, gets := fake.counts()
	if puts != 1 {
		t.Fatalf("首次发布 PUT=%d，期望 1", puts)
	}
	if gets != 0 {
		t.Fatalf("发布不应在写入前/后对同 id 发 GET（ESA EdgeKV 边缘缓存会固化疗 404/旧值），实际 GET=%d", gets)
	}
	snapshot := c.EasyShareSnapshot()
	if snapshot.Status != "ready" || len(snapshot.Code) != easyShareCodeLen {
		t.Fatalf("发布后状态异常: %+v", snapshot)
	}
	if snapshot.Link != fake.server.URL+"/#"+snapshot.Code {
		t.Fatalf("分享链接异常: %q", snapshot.Link)
	}
	firstCode := snapshot.Code
	if c.store.Value.EasyShare.PublishedDigest == "" {
		t.Fatal("发布摘要未保存")
	}
	// 云端记录能用该提取码解出同样的参数
	if got, _ := c.store.EasyShareSecret(); got != secret {
		t.Fatal("写密钥读取异常")
	}
	fake.mu.Lock()
	record := fake.records[EasyShareID(firstCode)]
	fake.mu.Unlock()
	decoded, err := decryptEasyShare(firstCode, record)
	if err != nil || decoded.NetworkName != hint.NetworkName || decoded.HostVirtualIP != hint.HostVirtualIP {
		t.Fatalf("云端密文解密异常: %+v %v", decoded, err)
	}
	if decoded.Iat == 0 {
		t.Fatal("iat 未写入")
	}

	// 同一参数再次触发：0 请求
	c.tryPublishEasyShare(hint)
	puts2, gets2 := fake.counts()
	if puts2 != puts || gets2 != gets {
		t.Fatalf("参数未变不应发请求：PUT %d→%d GET %d→%d", puts, puts2, gets, gets2)
	}

	// 凭据变化：换新提取码 + 一次 PUT
	changed := hint
	changed.NetworkSecret = "fedcba9876543210fedcba9876543210"
	c.tryPublishEasyShare(changed)
	puts3, gets3 := fake.counts()
	if puts3 != puts2+1 {
		t.Fatalf("凭据变化应写一次 PUT：%d→%d", puts2, puts3)
	}
	if gets3 != gets2 {
		t.Fatalf("换码时不应发 GET（含查撞码）：GET %d→%d", gets2, gets3)
	}
	second := c.EasyShareSnapshot()
	if second.Status != "ready" || second.Code == firstCode {
		t.Fatalf("凭据变化应换新码: %+v", second)
	}
	// 新码记录解出新凭据，旧码仍是旧凭据
	fake.mu.Lock()
	newRecord := fake.records[EasyShareID(second.Code)]
	oldRecord := fake.records[EasyShareID(firstCode)]
	fake.mu.Unlock()
	if decodedNew, err := decryptEasyShare(second.Code, newRecord); err != nil || decodedNew.NetworkSecret != changed.NetworkSecret {
		t.Fatalf("新码记录异常: %+v %v", decodedNew, err)
	}
	if decodedOld, err := decryptEasyShare(firstCode, oldRecord); err != nil || decodedOld.NetworkSecret != hint.NetworkSecret {
		t.Fatalf("旧码记录应保持旧凭据: %+v %v", decodedOld, err)
	}
}

func TestPublishEasyShareRotatesCodeWhenPeersChange(t *testing.T) {
	secret := embeddedEasyShareWriteSecret()
	fake := newFakeEasyShareServer(t, secret)
	c := newEasyShareTestController(t, fake.server.URL, secret)
	hint := testEasyShareHint()
	c.tryPublishEasyShare(hint)
	first := c.EasyShareSnapshot()
	if first.Status != "ready" || first.Code == "" {
		t.Fatalf("首次发布异常: %+v", first)
	}
	// 自动组网重选了服务器：peers 变化 → 参数摘要变化 → 自动换新提取码并发布一次。
	reselected := hint
	reselected.Peers = []string{"tcp://new-relay.example:11010"}
	c.tryPublishEasyShare(reselected)
	second := c.EasyShareSnapshot()
	if second.Status != "ready" || second.Code == first.Code {
		t.Fatalf("peers 变化应换新提取码: first=%+v second=%+v", first, second)
	}
	puts, gets := fake.counts()
	if puts != 2 || gets != 0 {
		t.Fatalf("peers 变化应新增一次 PUT 且不发 GET：PUT=%d GET=%d", puts, gets)
	}
}

func TestPublishEasyShareFailureKeepsState(t *testing.T) {
	secret := embeddedEasyShareWriteSecret()
	fake := newFakeEasyShareServer(t, secret)
	fake.failPUT = true
	c := newEasyShareTestController(t, fake.server.URL, secret)
	hint := testEasyShareHint()

	c.tryPublishEasyShare(hint)
	snapshot := c.EasyShareSnapshot()
	if snapshot.Status != "error" || snapshot.Error == "" {
		t.Fatalf("失败应记录错误: %+v", snapshot)
	}
	if c.store.Value.EasyShare.PublishedDigest != "" || c.store.Value.EasyShare.Code != "" {
		t.Fatalf("失败不应写入提取码或摘要: %+v", c.store.Value.EasyShare)
	}
	puts, _ := fake.counts()
	if puts != 1 {
		t.Fatalf("失败应只尝试一次 PUT，实际 %d", puts)
	}
	// 冷却期内再次触发不应重复请求
	c.tryPublishEasyShare(hint)
	puts2, _ := fake.counts()
	if puts2 != puts {
		t.Fatalf("冷却期内不应重试：%d→%d", puts, puts2)
	}
}

func TestPublishEasyShareDisabledSendsNothing(t *testing.T) {
	secret := embeddedEasyShareWriteSecret()
	fake := newFakeEasyShareServer(t, secret)
	dir := t.TempDir()
	store, err := NewStore(dir, dir, b64Cipher{})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	c := &Controller{dir: dir, store: store, events: []Event{}}
	c.tryPublishEasyShare(testEasyShareHint())
	puts, gets := fake.counts()
	if puts != 0 || gets != 0 {
		t.Fatalf("未启用不应发请求: PUT=%d GET=%d", puts, gets)
	}
	if c.EasyShareSnapshot().Status != "disabled" {
		t.Fatalf("状态应为 disabled: %+v", c.EasyShareSnapshot())
	}
}

func TestRotateEasyShare(t *testing.T) {
	secret := embeddedEasyShareWriteSecret()
	fake := newFakeEasyShareServer(t, secret)
	c := newEasyShareTestController(t, fake.server.URL, secret)
	hint := testEasyShareHint()

	c.tryPublishEasyShare(hint)
	first := c.EasyShareSnapshot()
	if first.Status != "ready" || first.Code == "" {
		t.Fatalf("首次发布未就绪: %+v", first)
	}
	oldID := EasyShareID(first.Code)

	if _, err := c.RotateEasyShare(); err != nil {
		t.Fatalf("RotateEasyShare: %v", err)
	}
	fake.mu.Lock()
	oldRecord := fake.records[oldID]
	fake.mu.Unlock()
	if oldRecord == "" {
		t.Fatal("旧记录应保留（承载作废占位密文）")
	}
	if _, err := decryptEasyShare(first.Code, oldRecord); err == nil {
		t.Fatal("旧提取码仍能解密，应已失效")
	}
	afterRotate := c.EasyShareSnapshot()
	if afterRotate.Code != "" || afterRotate.Status == "ready" {
		t.Fatalf("轮换后旧提取码应清空: %+v", afterRotate)
	}

	// 组网已就绪时再次触发：应生成新码并完成发布
	c.tryPublishEasyShare(hint)
	next := c.EasyShareSnapshot()
	if next.Status != "ready" || next.Code == "" || next.Code == first.Code {
		t.Fatalf("轮换后应发布新提取码: %+v", next)
	}
	fake.mu.Lock()
	newRecord := fake.records[EasyShareID(next.Code)]
	fake.mu.Unlock()
	if decoded, err := decryptEasyShare(next.Code, newRecord); err != nil || decoded.NetworkName != hint.NetworkName {
		t.Fatalf("新提取码记录异常: %+v %v", decoded, err)
	}
}

func TestRotateEasyShareRequiresEnabled(t *testing.T) {
	dir := t.TempDir()
	store, err := NewStore(dir, dir, b64Cipher{})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	c := &Controller{dir: dir, store: store, events: []Event{}}
	if _, err := c.RotateEasyShare(); err == nil {
		t.Fatal("未启用分享时应拒绝轮换")
	}
}

func TestEasyShareCandidates(t *testing.T) {
	cases := []struct {
		in   string
		want []string
	}{
		{"https://api.zviewer.zero251.xyz", []string{"https://api.zviewer.zero251.xyz", "http://api.zviewer.zero251.xyz"}},
		{"https://api.example.com/", []string{"https://api.example.com", "http://api.example.com"}},
		{"https://api.example.com:443", []string{"https://api.example.com:443", "http://api.example.com"}},
		{"https://api.example.com:8443", []string{"https://api.example.com:8443", "http://api.example.com:8443"}},
		{"http://api.example.com", []string{"http://api.example.com"}},
	}
	for _, tc := range cases {
		got := easyShareCandidates(tc.in)
		if len(got) != len(tc.want) {
			t.Fatalf("easyShareCandidates(%q)=%v，期望 %v", tc.in, got, tc.want)
		}
		for i := range got {
			if got[i] != tc.want[i] {
				t.Fatalf("easyShareCandidates(%q)=%v，期望 %v", tc.in, got, tc.want)
			}
		}
	}
}

func TestEasyShareHTTPSFallbackToHTTP(t *testing.T) {
	secret := embeddedEasyShareWriteSecret()
	fake := newFakeEasyShareServer(t, secret)
	// httptest 服务器只提供明文 HTTP；把 endpoint 写成 https 模拟 HTTPS 不可用（证书未签发等）。
	httpsEndpoint := strings.Replace(fake.server.URL, "http://", "https://", 1)
	dir := t.TempDir()
	store, err := NewStore(dir, dir, b64Cipher{})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	if _, err := store.SaveEasyShare(map[string]any{"enabled": true, "endpoint": httpsEndpoint}, &secret); err != nil {
		t.Fatalf("SaveEasyShare: %v", err)
	}
	c := &Controller{dir: dir, store: store, events: []Event{}}
	defer forgetEasyShareBase(httpsEndpoint)

	c.tryPublishEasyShare(testEasyShareHint())
	snapshot := c.EasyShareSnapshot()
	if snapshot.Status != "ready" || len(snapshot.Code) != easyShareCodeLen {
		t.Fatalf("HTTPS 不可用时应回退 HTTP 发布成功: %+v", snapshot)
	}
	puts, gets := fake.counts()
	if puts != 1 || gets != 0 {
		t.Fatalf("回退后应完成 1 次 PUT 且不发 GET：PUT=%d GET=%d", puts, gets)
	}
	// 回退结果应被记住：后续请求直接走 http，不再先尝试 https
	if bases := easyShareRequestBases(httpsEndpoint); len(bases) != 1 || !strings.HasPrefix(bases[0], "http://") {
		t.Fatalf("应缓存回退后的 http 地址: %v", bases)
	}
}
