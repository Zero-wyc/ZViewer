package api_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"zviewer/backend/internal/share/piikbridge"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/whip"
)

// stubSignal 满足 whip.HostSignaler，配置接口与端点鉴权用例不会真的拨号
type stubSignal struct{}

func (stubSignal) Host(string) (piikbridge.Credentials, error) {
	return piikbridge.Credentials{}, errors.New("not used")
}
func (stubSignal) Viewer(string) (piikbridge.Credentials, error) {
	return piikbridge.Credentials{}, errors.New("not used")
}
func (stubSignal) SiteTicket(string) string          { return "ticket" }
func (stubSignal) LoopbackOrigin() string            { return "http://127.0.0.1:1" }
func (stubSignal) SetRoomSfuOnly(string, bool) error { return nil }

func newStubWhip() *whip.Manager {
	return whip.New(whip.Options{Signal: stubSignal{}})
}

// insertPushRoom 插一个投屏房间，streamKey 可为 nil
func (e *testEnv) insertPushRoom(t *testing.T, roomID, mode string, streamKey *string) {
	t.Helper()
	var key any
	if streamKey != nil {
		key = *streamKey
	}
	if _, err := e.conn.Exec(
		`INSERT INTO "room" ("roomId","name","status","mode","shareMethod","streamKey")
		 VALUES (?,?,?,?,?,?)`,
		roomID, "测试房间", "active", mode, "stream-push", key,
	); err != nil {
		t.Fatalf("插入房间失败: %v", err)
	}
}

func (e *testEnv) roomStreamKey(t *testing.T, roomID string) *string {
	t.Helper()
	var key *string
	if err := e.conn.QueryRow(
		`SELECT "streamKey" FROM "room" WHERE "roomId" = ?`, roomID,
	).Scan(&key); err != nil {
		t.Fatalf("读取 streamKey 失败: %v", err)
	}
	return key
}

// doObsConfig 发 obs-config 请求并可指定 Host 头
func (e *testEnv) doObsConfig(t *testing.T, roomID, token, host string) (*http.Response, string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/stream-push/obs-config/"+roomID, nil)
	if host != "" {
		req.Host = host
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	e.handler.ServeHTTP(rec, req)
	return rec.Result(), rec.Body.String()
}

func TestObsConfigRequiresAuth(t *testing.T) {
	env := newTestEnv(t)
	defer env.teardown()
	env.insertPushRoom(t, "PUSH0001", "screen-share", nil)

	resp, body := env.doObsConfig(t, "PUSH0001", "", "")
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("未登录应 401，得到 %d（%s）", resp.StatusCode, body)
	}
}

func TestObsConfigRejectsMissingRoom(t *testing.T) {
	env := newTestEnv(t)
	defer env.teardown()
	userID := env.seedUser(t, "alice", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "alice")

	resp, body := env.doObsConfig(t, "NOSUCHRM", token, "")
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("房间不存在应 404，得到 %d（%s）", resp.StatusCode, body)
	}
	if !strings.Contains(body, "房间不存在") {
		t.Fatalf("404 文案不对: %s", body)
	}
}

func TestObsConfigRejectsNonScreenShareRoom(t *testing.T) {
	env := newTestEnv(t)
	defer env.teardown()
	userID := env.seedUser(t, "alice", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "alice")
	env.insertPushRoom(t, "PUSH0002", "watch-together", nil)
	env.conn.Exec(`UPDATE room SET ownerUserId=? WHERE roomId=?`, userID, "PUSH0002")

	resp, body := env.doObsConfig(t, "PUSH0002", token, "")
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("非投屏模式应 400，得到 %d（%s）", resp.StatusCode, body)
	}
	if !strings.Contains(body, "该房间不是投屏模式") {
		t.Fatalf("400 文案不对: %s", body)
	}
}

func TestObsConfigRejectsWebrtcShareMethod(t *testing.T) {
	env := newTestEnvFull(t, nil, newStubWhip())
	defer env.teardown()
	userID := env.seedUser(t, "alice", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "alice")
	env.insertPushRoom(t, "PUSH0009", "screen-share", nil)
	env.conn.Exec(`UPDATE room SET ownerUserId=?, shareMethod='webrtc' WHERE roomId=?`, userID, "PUSH0009")

	resp, body := env.doObsConfig(t, "PUSH0009", token, "")
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("WebRTC 子模式应 400，得到 %d（%s）", resp.StatusCode, body)
	}
	if !strings.Contains(body, "未启用 OBS 推流") {
		t.Fatalf("400 文案不对: %s", body)
	}
}

func TestObsConfigUnavailableWithoutWhip(t *testing.T) {
	env := newTestEnv(t)
	defer env.teardown()
	userID := env.seedUser(t, "alice", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "alice")
	env.insertPushRoom(t, "PUSH0008", "screen-share", nil)
	env.conn.Exec(`UPDATE room SET ownerUserId=? WHERE roomId=?`, userID, "PUSH0008")

	resp, body := env.doObsConfig(t, "PUSH0008", token, "")
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("WHIP 未启用应 503，得到 %d（%s）", resp.StatusCode, body)
	}
}

type whipConfigBody struct {
	Success bool   `json:"success"`
	Server  string `json:"server"`
	Token   string `json:"token"`
	Key     string `json:"key"`
	Message string `json:"message"`
}

func TestObsConfigGeneratesStreamKey(t *testing.T) {
	env := newTestEnvFull(t, nil, newStubWhip())
	defer env.teardown()
	userID := env.seedUser(t, "alice", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "alice")
	env.insertPushRoom(t, "PUSH0003", "screen-share", nil)
	env.conn.Exec(`UPDATE room SET ownerUserId=? WHERE roomId=?`, userID, "PUSH0003")

	resp, body := env.doObsConfig(t, "PUSH0003", token, "media.example.com:3333")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("应 200，得到 %d（%s）", resp.StatusCode, body)
	}
	if got := resp.Header.Get("Content-Disposition"); got != "" {
		t.Fatalf("WHIP 配置不应作为附件下载: %q", got)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	var cfg whipConfigBody
	if err := json.Unmarshal([]byte(body), &cfg); err != nil {
		t.Fatalf("响应不是合法 JSON: %v（%s）", err, body)
	}
	if !cfg.Success {
		t.Fatalf("success 应为 true: %s", body)
	}
	if len(cfg.Key) != 8 {
		t.Fatalf("许可长度 = %d, want 8（%q）", len(cfg.Key), cfg.Key)
	}
	const wantServer = "http://media.example.com:3333/whip/"
	if cfg.Server != wantServer+cfg.Key {
		t.Fatalf("WHIP 地址 = %q, want %q", cfg.Server, wantServer+cfg.Key)
	}
	if len(cfg.Token) < 32 {
		t.Fatalf("Bearer 令牌过短: %q", cfg.Token)
	}
	// 生成的许可必须落库，再次获取配置仍拿到同一地址与令牌
	stored := env.roomStreamKey(t, "PUSH0003")
	if stored == nil || *stored != cfg.Key {
		t.Fatalf("许可未落库: stored=%v key=%q", stored, cfg.Key)
	}
	resp2, body2 := env.doObsConfig(t, "PUSH0003", token, "media.example.com:3333")
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("再次获取应 200，得到 %d（%s）", resp2.StatusCode, body2)
	}
	var again whipConfigBody
	if err := json.Unmarshal([]byte(body2), &again); err != nil {
		t.Fatal(err)
	}
	if again.Server != cfg.Server || again.Token != cfg.Token {
		t.Fatalf("再次获取配置发生变化: %+v -> %+v", cfg, again)
	}
}

func TestObsConfigReusesExistingStreamKey(t *testing.T) {
	env := newTestEnvFull(t, nil, newStubWhip())
	defer env.teardown()
	userID := env.seedUser(t, "alice", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "alice")
	existing := "AbCd2345"
	env.insertPushRoom(t, "PUSH0004", "screen-share", &existing)
	env.conn.Exec(`UPDATE room SET ownerUserId=? WHERE roomId=?`, userID, "PUSH0004")

	resp, body := env.doObsConfig(t, "PUSH0004", token, "media.example.com")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("应 200，得到 %d（%s）", resp.StatusCode, body)
	}
	var cfg whipConfigBody
	if err := json.Unmarshal([]byte(body), &cfg); err != nil {
		t.Fatalf("响应不是合法 JSON: %v（%s）", err, body)
	}
	if cfg.Key != existing || cfg.Server != "http://media.example.com/whip/"+existing {
		t.Fatalf("应复用已有许可 %q，实际 %+v", existing, cfg)
	}
	if stored := env.roomStreamKey(t, "PUSH0004"); stored == nil || *stored != existing {
		t.Fatalf("已有许可被覆盖: %v", stored)
	}
}

func TestObsConfigMigratesLegacyKeyOnceUnderConcurrentDownloads(t *testing.T) {
	env := newTestEnvFull(t, nil, newStubWhip())
	defer env.teardown()
	userID := env.seedUser(t, "obs-owner", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "obs-owner")
	legacy := strings.Repeat("AbCd2345", 4)
	env.insertPushRoom(t, "MIGRATE8", "screen-share", &legacy)
	env.conn.Exec(`UPDATE room SET ownerUserId=? WHERE roomId=?`, userID, "MIGRATE8")
	responses := make(chan *httptest.ResponseRecorder, 12)
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			req := httptest.NewRequest("GET", "/api/stream-push/obs-config/MIGRATE8", nil)
			req.Header.Set("Authorization", "Bearer "+token)
			rec := httptest.NewRecorder()
			env.handler.ServeHTTP(rec, req)
			responses <- rec
		})
	}
	wg.Wait()
	close(responses)
	stored := env.roomStreamKey(t, "MIGRATE8")
	if stored == nil || len(*stored) != 8 {
		t.Fatal("旧 32 位码未迁移为八位")
	}
	for rec := range responses {
		var cfg whipConfigBody
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &cfg) != nil ||
			cfg.Key != *stored || !strings.HasSuffix(cfg.Server, "/whip/"+*stored) {
			t.Fatalf("并发配置未返回同一个已保存的许可：%d %s", rec.Code, rec.Body.String())
		}
	}
	// 房主不匹配或房间已关闭时不能改写推流码
	otherOwner := userID + 1
	if _, err := store.NewRooms(env.conn).EnsureStreamKey(context.Background(), "MIGRATE8", &otherOwner, "NEWKEY88"); err == nil {
		t.Fatal("房主不匹配时仍允许更新")
	}
	env.conn.Exec(`UPDATE room SET status='closed' WHERE roomId='MIGRATE8'`)
	if _, err := store.NewRooms(env.conn).EnsureStreamKey(context.Background(), "MIGRATE8", &userID, "NEWKEY88"); err == nil {
		t.Fatal("已关闭房间仍允许更新")
	}
}

func TestObsConfigUsesForwardedHeadersOnlyFromTrustedProxy(t *testing.T) {
	env := newTestEnvFull(t, nil, newStubWhip())
	defer env.teardown()
	userID := env.seedUser(t, "alice", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "alice")
	env.insertPushRoom(t, "PUSH0005", "screen-share", nil)
	env.conn.Exec(`UPDATE room SET ownerUserId=? WHERE roomId=?`, userID, "PUSH0005")

	request := func(remote string) whipConfigBody {
		req := httptest.NewRequest(http.MethodGet, "/api/stream-push/obs-config/PUSH0005", nil)
		req.Host = "internal.local:3333"
		req.RemoteAddr = remote + ":50000"
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Forwarded-Host", "media.example.com")
		req.Header.Set("X-Forwarded-Proto", "https")
		rec := httptest.NewRecorder()
		env.handler.ServeHTTP(rec, req)
		if rec.Code != 200 {
			t.Fatalf("应 200，得到 %d（%s）", rec.Code, rec.Body.String())
		}
		var cfg whipConfigBody
		if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
			t.Fatal(err)
		}
		return cfg
	}

	t.Setenv("TRUSTED_PROXY_CIDRS", "10.0.0.0/8")
	if cfg := request("10.1.2.3"); !strings.HasPrefix(cfg.Server, "https://media.example.com/whip/") {
		t.Fatalf("受信代理的转发头未生效: %+v", cfg)
	}
	if cfg := request("203.0.113.7"); !strings.HasPrefix(cfg.Server, "http://internal.local:3333/whip/") {
		t.Fatalf("非受信来源不应采信转发头: %+v", cfg)
	}
}

// whipRequest 向 /whip 路径发请求
func (e *testEnv) whipRequest(t *testing.T, method, path, token, contentType, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	rec := httptest.NewRecorder()
	e.handler.ServeHTTP(rec, req)
	return rec
}

func (e *testEnv) issueWhipPermit(t *testing.T, roomID, token string) whipConfigBody {
	t.Helper()
	resp, body := e.doObsConfig(t, roomID, token, "media.example.com:3333")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("获取配置失败: %d %s", resp.StatusCode, body)
	}
	var cfg whipConfigBody
	if err := json.Unmarshal([]byte(body), &cfg); err != nil {
		t.Fatal(err)
	}
	return cfg
}

const sampleH264Offer = "v=0\r\n" +
	"o=- 1 1 IN IP4 127.0.0.1\r\n" +
	"s=-\r\n" +
	"t=0 0\r\n" +
	"m=video 9 UDP/TLS/RTP/SAVPF 102\r\n" +
	"c=IN IP4 0.0.0.0\r\n" +
	"a=rtpmap:102 H264/90000\r\n" +
	"a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1\r\n"

func TestWhipEndpointAuthorization(t *testing.T) {
	env := newTestEnvFull(t, nil, newStubWhip())
	defer env.teardown()
	userID := env.seedUser(t, "alice", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "alice")
	env.insertPushRoom(t, "WHIP0001", "screen-share", nil)
	env.conn.Exec(`UPDATE room SET ownerUserId=? WHERE roomId=?`, userID, "WHIP0001")
	cfg := env.issueWhipPermit(t, "WHIP0001", token)
	path := "/whip/" + cfg.Key

	if rec := env.whipRequest(t, http.MethodPost, path, "", "application/sdp", sampleH264Offer); rec.Code != http.StatusUnauthorized {
		t.Fatalf("缺少令牌应 401，得到 %d", rec.Code)
	} else if got := rec.Header().Get("WWW-Authenticate"); !strings.Contains(got, "Bearer") {
		t.Fatalf("401 缺少 WWW-Authenticate: %q", got)
	}
	if rec := env.whipRequest(t, http.MethodPost, path, "wrong-token", "application/sdp", sampleH264Offer); rec.Code != http.StatusUnauthorized {
		t.Fatalf("错误令牌应 401，得到 %d", rec.Code)
	}
	if rec := env.whipRequest(t, http.MethodPost, "/whip/NOSUCHID", cfg.Token, "application/sdp", sampleH264Offer); rec.Code != http.StatusNotFound {
		t.Fatalf("未知许可应 404，得到 %d", rec.Code)
	}
	if rec := env.whipRequest(t, http.MethodOptions, path, "", "", ""); rec.Code != http.StatusNoContent {
		t.Fatalf("OPTIONS 应 204，得到 %d", rec.Code)
	} else if rec.Header().Get("Accept-Post") != "application/sdp" {
		t.Fatalf("OPTIONS Accept-Post 不对: %q", rec.Header().Get("Accept-Post"))
	}
	if rec := env.whipRequest(t, http.MethodGet, path, cfg.Token, "", ""); rec.Code != http.StatusOK {
		t.Fatalf("GET 描述应 200，得到 %d", rec.Code)
	} else if rec.Header().Get("Accept-Post") != "application/sdp" {
		t.Fatalf("GET Accept-Post 不对: %q", rec.Header().Get("Accept-Post"))
	}
	if rec := env.whipRequest(t, http.MethodDelete, path+"/gen", cfg.Token, "", ""); rec.Code != http.StatusNotFound {
		t.Fatalf("未知代际 DELETE 应 404，得到 %d", rec.Code)
	}
}

func TestWhipOfferValidation(t *testing.T) {
	allowed := true
	env := newTestEnvFull(t, nil, whip.New(whip.Options{
		Signal:    stubSignal{},
		Authorize: func(context.Context, string) bool { return allowed },
	}))
	defer env.teardown()
	userID := env.seedUser(t, "alice", "pass1234", "user", "active")
	token := env.token(t, userID, "user", "alice")
	env.insertPushRoom(t, "WHIP0002", "screen-share", nil)
	env.conn.Exec(`UPDATE room SET ownerUserId=? WHERE roomId=?`, userID, "WHIP0002")
	cfg := env.issueWhipPermit(t, "WHIP0002", token)
	path := "/whip/" + cfg.Key

	if rec := env.whipRequest(t, http.MethodPost, path, cfg.Token, "text/plain", sampleH264Offer); rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("Content-Type 错误应 415，得到 %d", rec.Code)
	}
	if rec := env.whipRequest(t, http.MethodPost, path, cfg.Token, "application/sdp", ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("空 offer 应 400，得到 %d", rec.Code)
	}
	for name, offer := range map[string]string{
		"无视频":       "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n",
		"非 H264":    "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\n",
		"Opus 缺失":   "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 PCMU/8000\r\n",
		"simulcast": "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\na=simulcast:send 0~1\r\n",
		"两路视频":      "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n",
	} {
		t.Run(name, func(t *testing.T) {
			rec := env.whipRequest(t, http.MethodPost, path, cfg.Token, "application/sdp", offer)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("应 400，得到 %d（%s）", rec.Code, rec.Body.String())
			}
		})
	}

	// 切离 stream-push 后同一许可不再允许发布，且 Authorize 在握手前复核
	allowed = false
	env.conn.Exec(`UPDATE room SET shareMethod='webrtc' WHERE roomId='WHIP0002'`)
	rec := env.whipRequest(t, http.MethodPost, path, cfg.Token, "application/sdp", sampleH264Offer)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("房间已切离推流应 403，得到 %d（%s）", rec.Code, rec.Body.String())
	}
}
