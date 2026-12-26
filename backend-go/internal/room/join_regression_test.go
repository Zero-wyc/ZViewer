package room

import (
	"context"
	"encoding/json"
	"testing"

	"golang.org/x/crypto/bcrypt"

	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
)

type joinTestSocket struct {
	sc   *sio.Socket
	data map[string]any
}

// newJoinTestSocket 构造连接并把同一份 data map 同时挂到 Socket 与 fakeHub，
// 与生产里 Hub.SocketData 读到的就是 socket.Data 一致。
func newJoinTestSocket(env *testEnv, id string, data map[string]any) *joinTestSocket {
	if data == nil {
		data = map[string]any{}
	}
	env.hub.online[id] = true
	env.hub.socketData[id] = data
	return &joinTestSocket{sc: &sio.Socket{ID: id, Data: data}, data: data}
}

func jsonArgs(t *testing.T, payload any) []json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	return []json.RawMessage{raw}
}

func callAck(t *testing.T, fn func(ack func(...any))) AckResponse {
	t.Helper()
	var got AckResponse
	called := 0
	fn(func(vals ...any) {
		called++
		if len(vals) > 0 {
			resp, ok := vals[0].(AckResponse)
			if !ok {
				t.Fatalf("ack 载荷类型 = %T, want AckResponse", vals[0])
			}
			got = resp
		}
	})
	if called != 1 {
		t.Fatalf("ack 调用次数 = %d, want 1", called)
	}
	return got
}

func seedSharer(t *testing.T, env *testEnv, roomID, socketID string, ownerID int64) {
	t.Helper()
	ctx := context.Background()
	uid := ownerID
	if err := env.svc.Sessions.Create(ctx, &store.Session{
		RoomID: roomID, SocketID: socketID, Role: store.SessionRoleSharer, UserID: &uid,
	}); err != nil {
		t.Fatalf("写入房主会话失败: %v", err)
	}
	env.hub.online[socketID] = true
}

func requestJoin(t *testing.T, env *testEnv, sc *sio.Socket, roomID, password, name string) AckResponse {
	t.Helper()
	return callAck(t, func(ack func(...any)) {
		env.svc.handleRequestJoin(sc, jsonArgs(t, map[string]any{
			"roomId": roomID, "password": password, "name": name,
		}), ack)
	})
}

func joinViewers(t *testing.T, env *testEnv, roomID string) []*store.Session {
	t.Helper()
	list, err := env.svc.Viewers(context.Background(), roomID)
	if err != nil {
		t.Fatalf("查询在线观众失败: %v", err)
	}
	return list
}

// 免审批进房：一次准入查询同时完成校验、建档与快照补发，不再重复查库
func TestRequestJoinFreePathBootstrapsAndResyncs(t *testing.T) {
	env := newTestEnv(t)
	owner := int64(7)
	env.insertRoom(t, "JOINFREE", &owner, 10, false)
	if _, err := env.db.Exec(`UPDATE "room" SET "moviePermission"=? WHERE "roomId"=?`,
		`{"allowMembers":true}`, "JOINFREE"); err != nil {
		t.Fatalf("写点片权限失败: %v", err)
	}
	seedSharer(t, env, "JOINFREE", "host-free", owner)

	viewer := newJoinTestSocket(env, "v-free", map[string]any{
		"userId": int64(0), "role": RoleGuest, "guestId": "g-free",
	})
	ack := requestJoin(t, env, viewer.sc, "JOINFREE", "", "访客甲")
	if !ack.Success || ack.Message != "已加入房间" {
		t.Fatalf("进房失败: %+v", ack)
	}
	if len(env.hub.joined) != 1 || env.hub.joined[0] != "v-free|JOINFREE" {
		t.Fatalf("join 记录 = %v, want [v-free|JOINFREE]", env.hub.joined)
	}
	viewers := joinViewers(t, env, "JOINFREE")
	if len(viewers) != 1 || viewers[0].SocketID != "v-free" {
		t.Fatalf("在线观众 = %+v, want 仅 v-free", viewers)
	}
	if viewers[0].GuestID == nil || *viewers[0].GuestID != "g-free" {
		t.Fatalf("游客会话未记录 guestId: %+v", viewers[0])
	}

	// join-approved 必须带点片权限，观众无需再多打一次可能 403 的 HTTP
	if !env.hub.hasDirect("v-free", "join-approved") {
		t.Fatal("未向观众下发 join-approved")
	}
	approved, ok := env.hub.payloads["v-free|join-approved"][0].(map[string]any)
	if !ok {
		t.Fatalf("join-approved 载荷类型异常: %T", env.hub.payloads["v-free|join-approved"][0])
	}
	perm, ok := approved["permission"].(MoviePermission)
	if !ok || !perm.AllowMembers {
		t.Fatalf("join-approved 未携带正确权限: %#v", approved["permission"])
	}
	for _, event := range []string{"movie-list", "current-movie", "room-members"} {
		if !env.hub.hasDirect("v-free", event) {
			t.Fatalf("未向观众下发 %s", event)
		}
	}
	if !env.hub.hasRoomEvent("JOINFREE", "viewer-joined") {
		t.Fatal("未广播 viewer-joined")
	}
	joined, _ := env.hub.payloads["JOINFREE|viewer-joined"][0].(map[string]any)
	if joined["guestId"] != "g-free" || joined["username"] != "访客甲" {
		t.Fatalf("viewer-joined 载荷不符: %#v", joined)
	}
	snapshot, ok := env.hub.payloads["v-free|room-members"][0].(*roomMembers)
	if !ok || len(snapshot.Viewers) != 1 || snapshot.Viewers[0].SocketID != "v-free" {
		t.Fatalf("room-members 快照不符: %#v", env.hub.payloads["v-free|room-members"][0])
	}

	// 重复 request-join：不新增会话、不重复广播 viewer-joined，但补发快照
	beforeJoined := len(env.hub.payloads["JOINFREE|viewer-joined"])
	beforeApproved := len(env.hub.payloads["v-free|join-approved"])
	ack = requestJoin(t, env, viewer.sc, "JOINFREE", "", "访客甲")
	if !ack.Success || ack.Message != "已加入房间" {
		t.Fatalf("重复进房失败: %+v", ack)
	}
	if got := len(joinViewers(t, env, "JOINFREE")); got != 1 {
		t.Fatalf("重复进房后在线观众 = %d, want 1", got)
	}
	if got := len(env.hub.payloads["JOINFREE|viewer-joined"]); got != beforeJoined {
		t.Fatalf("重复进房重复广播 viewer-joined: %d -> %d", beforeJoined, got)
	}
	if got := len(env.hub.payloads["v-free|join-approved"]); got != beforeApproved+1 {
		t.Fatalf("重复进房未补发 join-approved: %d -> %d", beforeApproved, got)
	}

	// 显式离开房间：结束会话、退出广播组并广播 viewer-left
	leaveAck := callAck(t, func(ack func(...any)) {
		env.svc.handleLeaveRoom(viewer.sc, jsonArgs(t, map[string]any{"roomId": "JOINFREE"}), ack)
	})
	if !leaveAck.Success {
		t.Fatalf("退房失败: %+v", leaveAck)
	}
	if got := len(joinViewers(t, env, "JOINFREE")); got != 0 {
		t.Fatalf("退房后在线观众 = %d, want 0", got)
	}
	if len(env.hub.left) == 0 || env.hub.left[len(env.hub.left)-1] != "v-free|JOINFREE" {
		t.Fatalf("退房未退出广播组: %v", env.hub.left)
	}
	if !env.hub.hasRoomEvent("JOINFREE", "viewer-left") {
		t.Fatal("退房未广播 viewer-left")
	}
	var stillActive int
	if err := env.db.QueryRow(`SELECT COUNT(*) FROM "session" WHERE "socketId"='v-free' AND "endedAt" IS NULL`).Scan(&stillActive); err != nil {
		t.Fatalf("统计会话失败: %v", err)
	}
	if stillActive != 0 {
		t.Fatalf("退房后仍有活跃会话 %d 条", stillActive)
	}
}

// 同一连接切换到另一个房间：旧房间会话必须结束并退出广播组
func TestRequestJoinSwitchingRoomCleansPreviousSession(t *testing.T) {
	env := newTestEnv(t)
	owner := int64(1)
	env.insertRoom(t, "ROOMSWA", &owner, 10, false)
	env.insertRoom(t, "ROOMSWB", &owner, 10, false)
	seedSharer(t, env, "ROOMSWA", "host-a", owner)
	seedSharer(t, env, "ROOMSWB", "host-b", owner)

	viewer := newJoinTestSocket(env, "v-switch", map[string]any{
		"userId": int64(42), "role": RoleUser, "username": "switch-user",
	})
	if ack := requestJoin(t, env, viewer.sc, "ROOMSWA", "", "切换用户"); !ack.Success {
		t.Fatalf("加入 ROOMSWA 失败: %+v", ack)
	}
	if len(joinViewers(t, env, "ROOMSWA")) != 1 {
		t.Fatal("ROOMSWA 应有 1 名观众")
	}

	if ack := requestJoin(t, env, viewer.sc, "ROOMSWB", "", "切换用户"); !ack.Success {
		t.Fatalf("加入 ROOMSWB 失败: %+v", ack)
	}
	if got := len(joinViewers(t, env, "ROOMSWA")); got != 0 {
		t.Fatalf("切房后 ROOMSWA 观众 = %d, want 0", got)
	}
	if got := len(joinViewers(t, env, "ROOMSWB")); got != 1 {
		t.Fatalf("切房后 ROOMSWB 观众 = %d, want 1", got)
	}
	leftA := false
	for _, item := range env.hub.left {
		if item == "v-switch|ROOMSWA" {
			leftA = true
		}
	}
	if !leftA {
		t.Fatalf("切房未退出旧广播组: %v", env.hub.left)
	}
	if !env.hub.hasRoomEvent("ROOMSWA", "viewer-left") {
		t.Fatal("切房未在旧房间广播 viewer-left")
	}
}

// 无主房间认领必须先通过密码，不能凭登录态跳过密码直接成为房主
func TestRequestJoinOrphanClaimRequiresPassword(t *testing.T) {
	env := newTestEnv(t)
	hash, err := bcrypt.GenerateFromPassword([]byte("secret-pass"), bcrypt.MinCost)
	if err != nil {
		t.Fatalf("生成密码失败: %v", err)
	}
	env.insertRoom(t, "JOINORPH", nil, 10, false)
	if _, err := env.db.Exec(`UPDATE "room" SET "password"=? WHERE "roomId"=?`,
		string(hash), "JOINORPH"); err != nil {
		t.Fatalf("写入密码失败: %v", err)
	}

	viewer := newJoinTestSocket(env, "orphan-u1", map[string]any{
		"userId": int64(1), "role": RoleUser, "username": "claimer",
	})
	for _, password := range []string{"", "wrong-pass"} {
		ack := requestJoin(t, env, viewer.sc, "JOINORPH", password, "认领者")
		if ack.Success || ack.Message != "密码错误" {
			t.Fatalf("密码 %q 应被拒: %+v", password, ack)
		}
	}
	var ownerID *int64
	if err := env.db.QueryRow(`SELECT "ownerUserId" FROM "room" WHERE "roomId"='JOINORPH'`).Scan(&ownerID); err != nil {
		t.Fatalf("读取房主失败: %v", err)
	}
	if ownerID != nil {
		t.Fatalf("错误密码已改写房主: %v", *ownerID)
	}
	var sharerCount int
	if err := env.db.QueryRow(`SELECT COUNT(*) FROM "session" WHERE "roomId"='JOINORPH' AND "role"='sharer'`).Scan(&sharerCount); err != nil {
		t.Fatalf("统计房主会话失败: %v", err)
	}
	if sharerCount != 0 {
		t.Fatalf("错误密码创建了房主会话 %d 条", sharerCount)
	}

	ack := requestJoin(t, env, viewer.sc, "JOINORPH", "secret-pass", "认领者")
	if !ack.Success || ack.Message != "已恢复房主身份" {
		t.Fatalf("正确密码认领失败: %+v", ack)
	}
	data, ok := ack.Data.(map[string]any)
	if !ok || data["isHost"] != true {
		t.Fatalf("认领响应缺少 isHost: %#v", ack.Data)
	}
	if err := env.db.QueryRow(`SELECT "ownerUserId" FROM "room" WHERE "roomId"='JOINORPH'`).Scan(&ownerID); err != nil {
		t.Fatalf("读取房主失败: %v", err)
	}
	if ownerID == nil || *ownerID != 1 {
		t.Fatalf("ownerUserId = %v, want 1", ownerID)
	}
	if len(env.hub.joined) == 0 || env.hub.joined[0] != "orphan-u1|JOINORPH" {
		t.Fatalf("房主恢复未加入广播组: %v", env.hub.joined)
	}
}

// 已是房主（ownerUserId 匹配）时恢复身份不需要再输房间密码
func TestRequestJoinOwnerRecoverySkipsPassword(t *testing.T) {
	env := newTestEnv(t)
	hash, err := bcrypt.GenerateFromPassword([]byte("owner-pass"), bcrypt.MinCost)
	if err != nil {
		t.Fatalf("生成密码失败: %v", err)
	}
	owner := int64(5)
	env.insertRoom(t, "JOINOWNR", &owner, 10, false)
	if _, err := env.db.Exec(`UPDATE "room" SET "password"=? WHERE "roomId"=?`,
		string(hash), "JOINOWNR"); err != nil {
		t.Fatalf("写入密码失败: %v", err)
	}
	seedSharer(t, env, "JOINOWNR", "old-host-sock", owner)
	env.hub.online["old-host-sock"] = false

	ownerSc := newJoinTestSocket(env, "new-host-sock", map[string]any{
		"userId": owner, "role": RoleUser, "username": "owner-user",
	})
	ack := requestJoin(t, env, ownerSc.sc, "JOINOWNR", "", "房主")
	if !ack.Success || ack.Message != "已恢复房主身份" {
		t.Fatalf("房主恢复不应要求密码: %+v", ack)
	}
	if len(env.hub.joined) == 0 || env.hub.joined[0] != "new-host-sock|JOINOWNR" {
		t.Fatalf("房主未加入广播组: %v", env.hub.joined)
	}
}

// 连续输错密码触发身份维度限流，阻止 bcrypt 暴力尝试
func TestRequestJoinPasswordRateLimited(t *testing.T) {
	env := newTestEnv(t)
	hash, err := bcrypt.GenerateFromPassword([]byte("right-pass"), bcrypt.MinCost)
	if err != nil {
		t.Fatalf("生成密码失败: %v", err)
	}
	owner := int64(1)
	env.insertRoom(t, "JOINRATE", &owner, 10, false)
	if _, err := env.db.Exec(`UPDATE "room" SET "password"=? WHERE "roomId"=?`,
		string(hash), "JOINRATE"); err != nil {
		t.Fatalf("写入密码失败: %v", err)
	}
	seedSharer(t, env, "JOINRATE", "host-rate", owner)

	viewer := newJoinTestSocket(env, "v-rate", map[string]any{
		"userId": int64(9), "role": RoleUser, "username": "bruteforcer",
	})
	for i := 0; i < joinPasswordLimit; i++ {
		ack := requestJoin(t, env, viewer.sc, "JOINRATE", "bad-pass", "尝试者")
		if ack.Success || ack.Message != "密码错误" {
			t.Fatalf("第 %d 次错误密码响应不符: %+v", i+1, ack)
		}
	}
	ack := requestJoin(t, env, viewer.sc, "JOINRATE", "right-pass", "尝试者")
	if ack.Success || ack.Message != "密码尝试次数过多，请稍后再试" {
		t.Fatalf("超过限流阈值后应被拒绝: %+v", ack)
	}
	if got := len(joinViewers(t, env, "JOINRATE")); got != 0 {
		t.Fatalf("限流期间不应准入，观众 = %d", got)
	}
}

// 需审批房间：申请只挂 pending，不建会话；批准后补发完整状态（含拆分字幕），
// 写入审批白名单并下发成员快照
func TestApproveJoinBootstrapsFullStateAndWhitelist(t *testing.T) {
	env := newTestEnv(t)
	owner := int64(1)
	env.insertRoom(t, "JOINAPPR", &owner, 10, true)
	if _, err := env.db.Exec(`UPDATE "room" SET "moviePermission"=? WHERE "roomId"=?`,
		`{"allowMembers":false,"allowedUserIds":[9]}`, "JOINAPPR"); err != nil {
		t.Fatalf("写点片权限失败: %v", err)
	}
	seedSharer(t, env, "JOINAPPR", "host-appr", owner)
	env.svc.SetSubtitleSettings("JOINAPPR", map[string]any{"enabled": true})
	env.svc.SetSubtitleTracks("JOINAPPR", map[string]any{"tracks": []any{}})

	viewer := newJoinTestSocket(env, "v-appr", map[string]any{
		"userId": int64(0), "role": RoleGuest, "guestId": "g-appr",
	})
	ack := requestJoin(t, env, viewer.sc, "JOINAPPR", "", "待审批观众")
	if !ack.Success || ack.Message != "等待分享端确认" {
		t.Fatalf("申请进房响应不符: %+v", ack)
	}
	if !env.hub.hasDirect("host-appr", "join-request") {
		t.Fatal("未通知房主审批")
	}
	if got := len(joinViewers(t, env, "JOINAPPR")); got != 0 {
		t.Fatalf("审批通过前不应创建观众会话，实际 = %d", got)
	}

	host := newJoinTestSocket(env, "host-appr", map[string]any{
		"userId": owner, "role": RoleUser, "username": "host",
	})
	approveAck := callAck(t, func(ack func(...any)) {
		env.svc.handleApproveJoin(host.sc, jsonArgs(t, map[string]any{"viewerSocketId": "v-appr"}), ack)
	})
	if !approveAck.Success {
		t.Fatalf("批准失败: %+v", approveAck)
	}
	if got := len(joinViewers(t, env, "JOINAPPR")); got != 1 {
		t.Fatalf("批准后在线观众 = %d, want 1", got)
	}
	if len(env.hub.joined) == 0 || env.hub.joined[0] != "v-appr|JOINAPPR" {
		t.Fatalf("批准后未加入广播组: %v", env.hub.joined)
	}

	// 事件顺序：join-approved → moderators-changed → movie-list → current-movie → 字幕
	direct := env.hub.direct
	indexOf := func(target string) int {
		for i, item := range direct {
			if item == target {
				return i
			}
		}
		return -1
	}
	order := []string{
		"v-appr|join-approved",
		"v-appr|moderators-changed",
		"v-appr|movie-list",
		"v-appr|current-movie",
		"v-appr|subtitle-settings",
		"v-appr|subtitle-tracks",
	}
	last := -1
	for _, target := range order {
		idx := indexOf(target)
		if idx < 0 {
			t.Fatalf("缺少事件 %s: %v", target, direct)
		}
		if idx < last {
			t.Fatalf("事件 %s 顺序错误: %v", target, direct)
		}
		last = idx
	}
	approved, _ := env.hub.payloads["v-appr|join-approved"][0].(map[string]any)
	perm, _ := approved["permission"].(MoviePermission)
	if len(perm.AllowedUserIDs) != 1 || perm.AllowedUserIDs[0] != 9 {
		t.Fatalf("批准路径 join-approved 权限不符: %#v", approved["permission"])
	}
	if !env.hub.hasDirect("v-appr", "room-members") {
		t.Fatal("批准后未下发 room-members")
	}
	if !env.hub.hasRoomEvent("JOINAPPR", "viewer-joined") {
		t.Fatal("批准后未广播 viewer-joined")
	}

	var approvedRaw string
	if err := env.db.QueryRow(`SELECT "approvedViewers" FROM "room" WHERE "roomId"='JOINAPPR'`).Scan(&approvedRaw); err != nil {
		t.Fatalf("读取白名单失败: %v", err)
	}
	if approvedContains(approvedRaw, 9) {
		t.Fatalf("游客批准不应写入 userId 白名单: %q", approvedRaw)
	}
}

// register-host 不带房间密码，只允许登记的所有者本人恢复；游客与无主房间认领必须走 request-join
func TestRegisterHostRequiresRegisteredOwner(t *testing.T) {
	env := newTestEnv(t)
	env.insertRoom(t, "JOINRHST", nil, 10, false)

	guest := newJoinTestSocket(env, "rh-guest", map[string]any{
		"userId": int64(0), "role": RoleGuest, "guestId": "g-rh",
	})
	if ack := callAck(t, func(ack func(...any)) {
		env.svc.handleRegisterHost(guest.sc, jsonArgs(t, map[string]any{"roomId": "JOINRHST"}), ack)
	}); ack.Success {
		t.Fatal("游客不应能通过 register-host 认领无主房间")
	}

	claimer := newJoinTestSocket(env, "rh-claimer", map[string]any{
		"userId": int64(2), "role": RoleUser, "username": "claimer",
	})
	if ack := callAck(t, func(ack func(...any)) {
		env.svc.handleRegisterHost(claimer.sc, jsonArgs(t, map[string]any{"roomId": "JOINRHST"}), ack)
	}); ack.Success {
		t.Fatal("非所有者不应能通过 register-host 认领无主房间")
	}
	var ownerID *int64
	var sharerCount int
	if err := env.db.QueryRow(`SELECT "ownerUserId" FROM "room" WHERE "roomId"='JOINRHST'`).Scan(&ownerID); err != nil {
		t.Fatalf("读取房主失败: %v", err)
	}
	if ownerID != nil {
		t.Fatalf("register-host 不应改写无主房间归属: %v", *ownerID)
	}
	if err := env.db.QueryRow(`SELECT COUNT(*) FROM "session" WHERE "roomId"='JOINRHST' AND "role"='sharer'`).Scan(&sharerCount); err != nil {
		t.Fatalf("统计房主会话失败: %v", err)
	}
	if sharerCount != 0 {
		t.Fatalf("被拒的 register-host 创建了房主会话 %d 条", sharerCount)
	}

	// 登记在 owner 名下的房间：所有者本人恢复仍正常
	owner := int64(5)
	env.insertRoom(t, "JOINRHOK", &owner, 10, false)
	ownerSc := newJoinTestSocket(env, "rh-owner", map[string]any{
		"userId": owner, "role": RoleUser, "username": "owner",
	})
	if ack := callAck(t, func(ack func(...any)) {
		env.svc.handleRegisterHost(ownerSc.sc, jsonArgs(t, map[string]any{"roomId": "JOINRHOK"}), ack)
	}); !ack.Success {
		t.Fatalf("所有者恢复房主失败: %+v", ack)
	}
	if err := env.db.QueryRow(`SELECT COUNT(*) FROM "session" WHERE "roomId"='JOINRHOK' AND "role"='sharer' AND "socketId"='rh-owner'`).Scan(&sharerCount); err != nil {
		t.Fatalf("统计房主会话失败: %v", err)
	}
	if sharerCount != 1 {
		t.Fatalf("所有者恢复后房主会话 = %d, want 1", sharerCount)
	}
}

// 登录观众批准后写入持久化白名单；再次申请可直接进入不占用待审批队列
func TestApproveJoinWritesPersistentWhitelist(t *testing.T) {
	env := newTestEnv(t)
	owner := int64(1)
	env.insertRoom(t, "JOINWHTE", &owner, 10, true)
	seedSharer(t, env, "JOINWHTE", "host-w", owner)

	viewer := newJoinTestSocket(env, "v-white", map[string]any{
		"userId": int64(21), "role": RoleUser, "username": "white-user",
	})
	if ack := requestJoin(t, env, viewer.sc, "JOINWHTE", "", "白名单观众"); !ack.Success {
		t.Fatalf("申请失败: %+v", ack)
	}
	host := newJoinTestSocket(env, "host-w", map[string]any{"userId": owner, "role": RoleUser})
	if ack := callAck(t, func(ack func(...any)) {
		env.svc.handleApproveJoin(host.sc, jsonArgs(t, map[string]any{"viewerSocketId": "v-white"}), ack)
	}); !ack.Success {
		t.Fatalf("批准失败: %+v", ack)
	}
	var approvedRaw string
	if err := env.db.QueryRow(`SELECT "approvedViewers" FROM "room" WHERE "roomId"='JOINWHTE'`).Scan(&approvedRaw); err != nil {
		t.Fatalf("读取白名单失败: %v", err)
	}
	if !approvedContains(approvedRaw, 21) {
		t.Fatalf("批准后未写入白名单: %q", approvedRaw)
	}

	// 换一条新连接（刷新）再次申请：命中白名单直接进入，不用再等房主确认
	// 旧连接先视作已断开，模拟刷新页面会先换 socket
	env.hub.online["v-white"] = false
	viewer2 := newJoinTestSocket(env, "v-white-2", map[string]any{
		"userId": int64(21), "role": RoleUser, "username": "white-user",
	})
	beforeRequests := 0
	for _, item := range env.hub.direct {
		if item == "host-w|join-request" {
			beforeRequests++
		}
	}
	ack := requestJoin(t, env, viewer2.sc, "JOINWHTE", "", "白名单观众")
	if !ack.Success || ack.Message != "已加入房间" {
		t.Fatalf("白名单回访应直接进入: %+v", ack)
	}
	afterRequests := 0
	for _, item := range env.hub.direct {
		if item == "host-w|join-request" {
			afterRequests++
		}
	}
	if afterRequests != beforeRequests {
		t.Fatalf("白名单用户不应再次触发审批: %d -> %d", beforeRequests, afterRequests)
	}
}
