package room

import (
	"context"
	"testing"

	"golang.org/x/crypto/bcrypt"

	"zviewer/backend/internal/sio"
)

// 远端 join_flow_test.go 覆盖了统一准入/收尾契约；本文件只保留合并进来的本地加固点回归：
// 无主房间认领需密码、房主恢复免密码、密码限流、显式退房、审批权限下发与 register-host 防绕过。

func requestJoinWithPassword(t *testing.T, env *testEnv, sc *sio.Socket, roomID, password string) AckResponse {
	t.Helper()
	return callAck(func(ack func(...any)) {
		env.svc.handleRequestJoin(sc, jsonArgs(map[string]any{
			"roomId": roomID, "password": password, "name": "观众",
		}), ack)
	})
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

	viewer := newTestSocket(env, "orphan-u1", UserPrincipal(1, RoleUser, "claimer", ""))
	for _, password := range []string{"", "wrong-pass"} {
		ack := requestJoinWithPassword(t, env, viewer, "JOINORPH", password)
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
	if n := activeSessionCount(t, env, "orphan-u1"); n != 0 {
		t.Fatalf("错误密码不应创建会话，实际 %d 条", n)
	}

	ack := requestJoinWithPassword(t, env, viewer, "JOINORPH", "secret-pass")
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
	if !containsString(env.hub.joined, "orphan-u1|JOINORPH") {
		t.Fatalf("房主恢复未加入广播组: %v", env.hub.joined)
	}
	if !env.hub.hasDirect("orphan-u1", "room-members") {
		t.Fatal("房主恢复未补发成员快照")
	}
}

// 已是房主（ownerUserId 匹配）时恢复身份不需要再输房间密码
func TestRequestJoinOwnerRecoverySkipsPassword(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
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
	oldHost := newTestSocket(env, "old-host-sock", UserPrincipal(owner, RoleUser, "owner", ""))
	if res, err := env.svc.RegisterHost(ctx, oldHost.ID, "JOINOWNR", owner); err != nil || res == nil {
		t.Fatalf("种子房主注册失败: res=%+v err=%v", res, err)
	}
	env.hub.online["old-host-sock"] = false

	ownerSc := newTestSocket(env, "new-host-sock", UserPrincipal(owner, RoleUser, "owner", ""))
	ack := requestJoinWithPassword(t, env, ownerSc, "JOINOWNR", "")
	if !ack.Success || ack.Message != "已恢复房主身份" {
		t.Fatalf("房主恢复不应要求密码: %+v", ack)
	}
	if !containsString(env.hub.joined, "new-host-sock|JOINOWNR") {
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
	host := newTestSocket(env, "host-rate", UserPrincipal(owner, RoleUser, "host", ""))
	if res, err := env.svc.RegisterHost(context.Background(), host.ID, "JOINRATE", owner); err != nil || res == nil {
		t.Fatalf("注册房主失败: res=%+v err=%v", res, err)
	}

	viewer := newTestSocket(env, "v-rate", UserPrincipal(9, RoleUser, "bruteforcer", ""))
	for i := 0; i < joinPasswordLimit; i++ {
		ack := requestJoinWithPassword(t, env, viewer, "JOINRATE", "bad-pass")
		if ack.Success || ack.Message != "密码错误" {
			t.Fatalf("第 %d 次错误密码响应不符: %+v", i+1, ack)
		}
	}
	ack := requestJoinWithPassword(t, env, viewer, "JOINRATE", "right-pass")
	if ack.Success || ack.Message != "密码尝试次数过多，请稍后再试" {
		t.Fatalf("超过限流阈值后应被拒绝: %+v", ack)
	}
	if n := activeSessionCount(t, env, "v-rate"); n != 0 {
		t.Fatalf("限流期间不应准入，活跃会话 = %d", n)
	}
}

// 观众显式退房：结束会话、退出广播组并广播 viewer-left；房主不能走 leave-room
func TestRequestJoinLeaveRoomCleansSession(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	owner := int64(1)
	env.insertRoom(t, "JOINLEAVE", &owner, 10, false)
	host := newTestSocket(env, "host-leave", UserPrincipal(owner, RoleUser, "host", ""))
	if res, err := env.svc.RegisterHost(ctx, host.ID, "JOINLEAVE", owner); err != nil || res == nil {
		t.Fatalf("注册房主失败: res=%+v err=%v", res, err)
	}

	viewer := newTestSocket(env, "v-leave", UserPrincipal(0, RoleGuest, "游客1234", "g-leave"))
	if ack := requestJoinWithPassword(t, env, viewer, "JOINLEAVE", ""); !ack.Success || ack.Message != "已加入房间" {
		t.Fatalf("免审批进房失败: %+v", ack)
	}
	if n, err := env.svc.ViewerCount(ctx, "JOINLEAVE"); err != nil || n != 1 {
		t.Fatalf("进房后观众数 = %d, err=%v, want 1", n, err)
	}

	hostLeave := callAck(func(ack func(...any)) {
		env.svc.handleLeaveRoom(host, jsonArgs(map[string]any{"roomId": "JOINLEAVE"}), ack)
	})
	if hostLeave.Success {
		t.Fatalf("房主不应能通过 leave-room 退出: %+v", hostLeave)
	}

	leaveAck := callAck(func(ack func(...any)) {
		env.svc.handleLeaveRoom(viewer, jsonArgs(map[string]any{"roomId": "JOINLEAVE"}), ack)
	})
	if !leaveAck.Success {
		t.Fatalf("观众退房失败: %+v", leaveAck)
	}
	if n := activeSessionCount(t, env, "v-leave"); n != 0 {
		t.Fatalf("退房后仍有活跃会话 %d 条", n)
	}
	if n, err := env.svc.ViewerCount(ctx, "JOINLEAVE"); err != nil || n != 0 {
		t.Fatalf("退房后观众数 = %d, err=%v, want 0", n, err)
	}
	if !containsString(env.hub.left, "v-leave|JOINLEAVE") {
		t.Fatalf("退房未退出广播组: %v", env.hub.left)
	}
	if !env.hub.hasRoomEvent("JOINLEAVE", "viewer-left") {
		t.Fatal("退房未广播 viewer-left")
	}
}

// 审批通过路径：join-approved 带入点片权限，并补齐字幕/房管/成员快照
func TestApproveJoinBootstrapsPermissionAndSnapshot(t *testing.T) {
	env := newTestEnv(t)
	owner := int64(1)
	env.insertRoom(t, "JOINAPPR", &owner, 10, true)
	if _, err := env.db.Exec(`UPDATE "room" SET "moviePermission"=? WHERE "roomId"=?`,
		`{"allowMembers":false,"allowedUserIds":[9]}`, "JOINAPPR"); err != nil {
		t.Fatalf("写点片权限失败: %v", err)
	}
	host := newTestSocket(env, "host-appr", UserPrincipal(owner, RoleUser, "host", ""))
	if res, err := env.svc.RegisterHost(context.Background(), host.ID, "JOINAPPR", owner); err != nil || res == nil {
		t.Fatalf("注册房主失败: res=%+v err=%v", res, err)
	}
	env.svc.SetSubtitleSettings("JOINAPPR", map[string]any{"enabled": true})
	env.svc.SetSubtitleTracks("JOINAPPR", map[string]any{"tracks": []any{}})

	guest := newTestSocket(env, "v-appr", UserPrincipal(0, RoleGuest, "游客5678", "g-appr"))
	ack := requestJoinWithPassword(t, env, guest, "JOINAPPR", "")
	if !ack.Success || ack.Message != "等待分享端确认" {
		t.Fatalf("待审批申请响应不符: %+v", ack)
	}
	if n := activeSessionCount(t, env, "v-appr"); n != 0 {
		t.Fatalf("审批前不应创建会话，实际 %d", n)
	}

	approveAck := callAck(func(ack func(...any)) {
		env.svc.handleApproveJoin(host, jsonArgs(map[string]any{"viewerSocketId": "v-appr"}), ack)
	})
	if !approveAck.Success {
		t.Fatalf("批准失败: %+v", approveAck)
	}
	if n := activeSessionCount(t, env, "v-appr"); n != 1 {
		t.Fatalf("批准后活跃会话 = %d, want 1", n)
	}
	approved := lastMapPayload(t, env.hub, "v-appr|join-approved")
	perm, ok := approved["permission"].(MoviePermission)
	if !ok || perm.AllowMembers || len(perm.AllowedUserIDs) != 1 || perm.AllowedUserIDs[0] != 9 {
		t.Fatalf("join-approved 未携带正确点片权限: %#v", approved["permission"])
	}
	for _, event := range []string{"movie-list", "current-movie", "subtitle-settings", "subtitle-tracks", "moderators-changed", "room-members"} {
		if !env.hub.hasDirect("v-appr", event) {
			t.Fatalf("批准后未下发 %s，已记录: %v", event, env.hub.direct)
		}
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

// register-host 不带房间密码，只允许登记的所有者本人恢复；无主房间认领必须走 request-join
func TestRegisterHostRequiresRegisteredOwner(t *testing.T) {
	env := newTestEnv(t)
	env.insertRoom(t, "JOINRHST", nil, 10, false)

	guest := newTestSocket(env, "rh-guest", UserPrincipal(0, RoleGuest, "游客", "g-rh"))
	if ack := callAck(func(ack func(...any)) {
		env.svc.handleRegisterHost(guest, jsonArgs(map[string]any{"roomId": "JOINRHST"}), ack)
	}); ack.Success {
		t.Fatal("游客不应能通过 register-host 认领无主房间")
	}

	claimer := newTestSocket(env, "rh-claimer", UserPrincipal(2, RoleUser, "claimer", ""))
	if ack := callAck(func(ack func(...any)) {
		env.svc.handleRegisterHost(claimer, jsonArgs(map[string]any{"roomId": "JOINRHST"}), ack)
	}); ack.Success {
		t.Fatal("非所有者不应能通过 register-host 认领无主房间")
	}
	var ownerID *int64
	if err := env.db.QueryRow(`SELECT "ownerUserId" FROM "room" WHERE "roomId"='JOINRHST'`).Scan(&ownerID); err != nil {
		t.Fatalf("读取房主失败: %v", err)
	}
	if ownerID != nil {
		t.Fatalf("register-host 不应改写无主房间归属: %v", *ownerID)
	}
	if n := activeSessionCount(t, env, "rh-claimer"); n != 0 {
		t.Fatalf("被拒的 register-host 创建了会话 %d 条", n)
	}

	owner := int64(5)
	env.insertRoom(t, "JOINRHOK", &owner, 10, false)
	ownerSc := newTestSocket(env, "rh-owner", UserPrincipal(owner, RoleUser, "owner", ""))
	if ack := callAck(func(ack func(...any)) {
		env.svc.handleRegisterHost(ownerSc, jsonArgs(map[string]any{"roomId": "JOINRHOK"}), ack)
	}); !ack.Success {
		t.Fatalf("所有者恢复房主失败: %+v", ack)
	}
	var sharerCount int
	if err := env.db.QueryRow(`SELECT COUNT(*) FROM "session" WHERE "roomId"='JOINRHOK' AND "role"='sharer' AND "socketId"='rh-owner' AND "endedAt" IS NULL`).Scan(&sharerCount); err != nil {
		t.Fatalf("统计房主会话失败: %v", err)
	}
	if sharerCount != 1 {
		t.Fatalf("所有者恢复后房主会话 = %d, want 1", sharerCount)
	}
}
