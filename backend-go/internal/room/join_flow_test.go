package room

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"

	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
)

func jsonArgs(v any) []json.RawMessage {
	raw, _ := json.Marshal(v)
	return []json.RawMessage{raw}
}

// newTestSocket 模拟一条已鉴权连接：socket.Data 与 Hub 快照共享同一份数据，
// 与生产 Hub 的读写语义保持一致（SetData/DeleteSocketData 都落在同一条连接上）。
func newTestSocket(env *testEnv, id string, p Principal) *sio.Socket {
	sc := &sio.Socket{ID: id, Data: map[string]any{PrincipalDataKey: p}}
	env.hub.socketData[id] = sc.Data
	env.hub.online[id] = true
	return sc
}

func callAck(fn func(ack func(...any))) AckResponse {
	var resp AckResponse
	fn(func(args ...any) {
		if len(args) == 0 {
			return
		}
		if r, ok := args[0].(AckResponse); ok {
			resp = r
		}
	})
	return resp
}

func lastMapPayload(t *testing.T, hub *fakeHub, key string) map[string]any {
	t.Helper()
	list := hub.payloads[key]
	if len(list) == 0 {
		t.Fatalf("没有收到事件载荷 %s（已记录: %v）", key, hub.keys())
	}
	m, ok := list[len(list)-1].(map[string]any)
	if !ok {
		t.Fatalf("%s 载荷不是 map: %#v", key, list[len(list)-1])
	}
	return m
}

func (h *fakeHub) keys() []string {
	out := make([]string, 0, len(h.payloads))
	for k := range h.payloads {
		out = append(out, k)
	}
	return out
}

func containsString(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

func activeSessionCount(t *testing.T, env *testEnv, socketID string) int {
	t.Helper()
	var n int
	if err := env.db.QueryRow(
		`SELECT COUNT(*) FROM "session" WHERE "socketId"=? AND "endedAt" IS NULL`, socketID,
	).Scan(&n); err != nil {
		t.Fatalf("统计活跃会话失败: %v", err)
	}
	return n
}

func TestJoinFinalizeContractAndRoomSwitchCleanup(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMJOINA", int64p(1), 10, false)
	env.insertRoom(t, "ROOMJOINB", int64p(2), 10, false)

	hostA := newTestSocket(env, "host-a", UserPrincipal(1, RoleUser, "hostA", ""))
	hostB := newTestSocket(env, "host-b", UserPrincipal(2, RoleUser, "hostB", ""))
	if res, err := env.svc.RegisterHost(ctx, hostA.ID, "ROOMJOINA", 1); err != nil || res == nil {
		t.Fatalf("注册房主 A 失败: res=%+v err=%v", res, err)
	}
	if res, err := env.svc.RegisterHost(ctx, hostB.ID, "ROOMJOINB", 2); err != nil || res == nil {
		t.Fatalf("注册房主 B 失败: res=%+v err=%v", res, err)
	}

	viewer := newTestSocket(env, "viewer-5", UserPrincipal(5, RoleUser, "alice", ""))
	resp := callAck(func(ack func(...any)) {
		env.svc.handleRequestJoin(viewer, jsonArgs(map[string]any{
			"roomId": "ROOMJOINA", "password": "", "name": "Alice",
		}), ack)
	})
	if !resp.Success || resp.Message != "已加入房间" {
		t.Fatalf("免审批加入应成功: %+v", resp)
	}

	// 统一收尾必须一次性补齐加入所需的全部状态
	approved := lastMapPayload(t, env.hub, "viewer-5|join-approved")
	name, _ := approved["name"].(*string)
	if approved["roomId"] != "ROOMJOINA" || name == nil || *name != "测试房间" {
		t.Fatalf("join-approved 载荷不符: %#v", approved)
	}
	if _, ok := approved["streamKey"]; !ok {
		t.Fatalf("join-approved 必须携带 streamKey 键: %#v", approved)
	}
	movieList := lastMapPayload(t, env.hub, "viewer-5|movie-list")
	if movieList["roomId"] != "ROOMJOINA" {
		t.Fatalf("movie-list 缺 roomId: %#v", movieList)
	}
	currentMovie := lastMapPayload(t, env.hub, "viewer-5|current-movie")
	if currentMovie["roomId"] != "ROOMJOINA" {
		t.Fatalf("current-movie 缺 roomId: %#v", currentMovie)
	}
	joinedPayload := lastMapPayload(t, env.hub, "ROOMJOINA|viewer-joined")
	if joinedPayload["roomId"] != "ROOMJOINA" || joinedPayload["viewerSocketId"] != "viewer-5" {
		t.Fatalf("viewer-joined 载荷不符: %#v", joinedPayload)
	}
	membersRaw := env.hub.payloads["viewer-5|room-members"]
	if len(membersRaw) == 0 {
		t.Fatal("缺少 room-members 快照")
	}
	if members, ok := membersRaw[len(membersRaw)-1].(*roomMembers); !ok || members.RoomID != "ROOMJOINA" {
		t.Fatalf("room-members 快照不符: %#v", membersRaw[len(membersRaw)-1])
	}

	// 切换房间：旧会话结束、旧房间收到 viewer-left，且一条 socket 只剩一条活跃会话
	env.hub.rooms = nil
	resp = callAck(func(ack func(...any)) {
		env.svc.handleRequestJoin(viewer, jsonArgs(map[string]any{
			"roomId": "ROOMJOINB", "password": "", "name": "Alice",
		}), ack)
	})
	if !resp.Success {
		t.Fatalf("切换房间加入应成功: %+v", resp)
	}
	left := lastMapPayload(t, env.hub, "ROOMJOINA|viewer-left")
	if left["roomId"] != "ROOMJOINA" || left["viewerSocketId"] != "viewer-5" {
		t.Fatalf("旧房间 viewer-left 载荷不符: %#v", left)
	}
	if !containsString(env.hub.left, "viewer-5|ROOMJOINA") {
		t.Fatalf("切换房间应先离开旧房间，实际 left=%v", env.hub.left)
	}
	if !containsString(env.hub.joined, "viewer-5|ROOMJOINB") {
		t.Fatalf("切换房间应加入新房间，实际 joined=%v", env.hub.joined)
	}
	if n := activeSessionCount(t, env, "viewer-5"); n != 1 {
		t.Fatalf("活跃会话数 = %d, want 1", n)
	}
	active, err := env.svc.ActiveSession(ctx, viewer.ID)
	if err != nil || active == nil || active.RoomID != "ROOMJOINB" {
		t.Fatalf("当前会话应位于新房间: %+v err=%v", active, err)
	}
	var history int
	if err := env.db.QueryRow(`SELECT COUNT(*) FROM "session" WHERE "socketId"='viewer-5'`).Scan(&history); err != nil {
		t.Fatalf("统计历史会话失败: %v", err)
	}
	if history != 2 {
		t.Fatalf("历史会话数 = %d, want 2（旧会话保留 endedAt）", history)
	}
}

func TestPendingJoinCancelApproveRejectAndExpiry(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMAPPR", int64p(1), 10, true)
	host := newTestSocket(env, "host-appr", UserPrincipal(1, RoleUser, "host", ""))
	if res, err := env.svc.RegisterHost(ctx, host.ID, "ROOMAPPR", 1); err != nil || res == nil {
		t.Fatalf("注册房主失败: res=%+v err=%v", res, err)
	}

	requestJoin := func(sc *sio.Socket) AckResponse {
		return callAck(func(ack func(...any)) {
			env.svc.handleRequestJoin(sc, jsonArgs(map[string]any{
				"roomId": "ROOMAPPR", "password": "",
			}), ack)
		})
	}
	approve := func(socketID string) AckResponse {
		return callAck(func(ack func(...any)) {
			env.svc.handleApproveJoin(host, jsonArgs(map[string]any{"viewerSocketId": socketID}), ack)
		})
	}
	reject := func(socketID string) AckResponse {
		return callAck(func(ack func(...any)) {
			env.svc.handleRejectJoin(host, jsonArgs(map[string]any{"viewerSocketId": socketID}), ack)
		})
	}

	v6 := newTestSocket(env, "viewer-6", UserPrincipal(6, RoleUser, "bob", ""))
	resp := requestJoin(v6)
	if !resp.Success || resp.Message != "等待分享端确认" {
		t.Fatalf("需审批房间应进入待审批: %+v", resp)
	}
	joinReq := lastMapPayload(t, env.hub, "host-appr|join-request")
	if joinReq["roomId"] != "ROOMAPPR" || joinReq["viewerSocketId"] != "viewer-6" {
		t.Fatalf("join-request 载荷不符: %#v", joinReq)
	}
	if _, ok := v6.GetData(pendingJoinKey); !ok {
		t.Fatal("待审批标记未写入连接")
	}

	// cancel-join 撤回申请
	resp = callAck(func(ack func(...any)) {
		env.svc.handleCancelJoin(v6, jsonArgs(map[string]any{"roomId": "ROOMAPPR"}), ack)
	})
	if !resp.Success {
		t.Fatalf("撤回申请应成功: %+v", resp)
	}
	if _, ok := v6.GetData(pendingJoinKey); ok {
		t.Fatal("撤回后待审批标记应被清除")
	}
	if resp = approve("viewer-6"); resp.Success {
		t.Fatalf("已撤回的申请不应还能通过: %+v", resp)
	}

	// 再次申请并批准：写入会话与持久化白名单
	if resp = requestJoin(v6); !resp.Success {
		t.Fatalf("重新申请失败: %+v", resp)
	}
	env.hub.direct = nil
	if resp = approve("viewer-6"); !resp.Success {
		t.Fatalf("批准失败: %+v", resp)
	}
	if n := activeSessionCount(t, env, "viewer-6"); n != 1 {
		t.Fatalf("批准后活跃会话 = %d, want 1", n)
	}
	approvedPayload := lastMapPayload(t, env.hub, "viewer-6|join-approved")
	if approvedPayload["roomId"] != "ROOMAPPR" {
		t.Fatalf("审批通过后的 join-approved 缺 roomId: %#v", approvedPayload)
	}
	room, err := env.svc.Rooms.FindByRoomID(ctx, "ROOMAPPR")
	if err != nil {
		t.Fatalf("读取房间失败: %v", err)
	}
	if idList := parseIDList(room.ApprovedViewers); len(idList) != 1 || idList[0] != 6 {
		t.Fatalf("审批白名单应记录 userId=6: raw=%q", room.ApprovedViewers)
	}

	// 拒绝路径：通知 join-rejected 且不建立会话
	v7 := newTestSocket(env, "viewer-7", UserPrincipal(7, RoleUser, "carol", ""))
	if resp = requestJoin(v7); !resp.Success {
		t.Fatalf("v7 申请失败: %+v", resp)
	}
	if resp = reject("viewer-7"); !resp.Success {
		t.Fatalf("拒绝失败: %+v", resp)
	}
	rejected := lastMapPayload(t, env.hub, "viewer-7|join-rejected")
	if rejected["roomId"] != "ROOMAPPR" {
		t.Fatalf("join-rejected 缺 roomId: %#v", rejected)
	}
	if n := activeSessionCount(t, env, "viewer-7"); n != 0 {
		t.Fatalf("被拒观众不应有活跃会话，实际 %d", n)
	}
	if _, ok := v7.GetData(pendingJoinKey); ok {
		t.Fatal("拒绝后待审批标记应被清除")
	}

	// 过期申请：即使房主点批准也必须失效，并清理残留标记
	v8 := newTestSocket(env, "viewer-8", UserPrincipal(8, RoleUser, "dave", ""))
	if resp = requestJoin(v8); !resp.Success {
		t.Fatalf("v8 申请失败: %+v", resp)
	}
	env.hub.socketData["viewer-8"][pendingJoinKey] = pendingJoin{
		RoomID:      "ROOMAPPR",
		RequestedAt: time.Now().Add(-3 * time.Minute),
	}
	if resp = approve("viewer-8"); resp.Success {
		t.Fatalf("过期申请不应被批准: %+v", resp)
	}
	if n := activeSessionCount(t, env, "viewer-8"); n != 0 {
		t.Fatalf("过期申请不应建立会话，实际 %d", n)
	}
	if _, ok := v8.GetData(pendingJoinKey); ok {
		t.Fatal("过期申请应被清理")
	}
}

func TestOwnerlessRoomClaimRules(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMORPH", nil, 10, false)

	// 游客不能通过 request-join 接管无主房间，也不能建立会话
	guest := newTestSocket(env, "guest-1", UserPrincipal(0, RoleGuest, "游客1234", "guest-uuid"))
	resp := callAck(func(ack func(...any)) {
		env.svc.handleRequestJoin(guest, jsonArgs(map[string]any{"roomId": "ROOMORPH"}), ack)
	})
	if resp.Success {
		t.Fatalf("游客不应能从无主房间自愈为房主: %+v", resp)
	}
	if n := activeSessionCount(t, env, "guest-1"); n != 0 {
		t.Fatalf("游客无主房间请求不应建立会话，实际 %d", n)
	}
	if res, err := env.svc.RegisterHost(ctx, guest.ID, "ROOMORPH", 0); err != nil || res != nil {
		t.Fatalf("游客 RegisterHost 应被拒绝: res=%+v err=%v", res, err)
	}
	room, _ := env.svc.Rooms.FindByRoomID(ctx, "ROOMORPH")
	if room.OwnerUserID != nil {
		t.Fatalf("游客不应占用房间归属: %v", *room.OwnerUserID)
	}

	// 正数 userId 的登录用户首次 request-join 原子接管并恢复为房主
	owner := newTestSocket(env, "user-3", UserPrincipal(3, RoleUser, "u3", ""))
	resp = callAck(func(ack func(...any)) {
		env.svc.handleRequestJoin(owner, jsonArgs(map[string]any{"roomId": "ROOMORPH"}), ack)
	})
	if !resp.Success || resp.Message != "已恢复房主身份" {
		t.Fatalf("登录用户应可接管无主房间: %+v", resp)
	}
	data, _ := resp.Data.(map[string]any)
	if data["isHost"] != true {
		t.Fatalf("接管响应必须标记 isHost: %#v", resp.Data)
	}
	room, _ = env.svc.Rooms.FindByRoomID(ctx, "ROOMORPH")
	if room.OwnerUserID == nil || *room.OwnerUserID != 3 {
		t.Fatalf("房间归属应被写为 userId=3，实际 %+v", room.OwnerUserID)
	}
	sharer, err := env.svc.Sessions.FindActiveByRoomRole(ctx, "ROOMORPH", store.SessionRoleSharer)
	if err != nil || sharer == nil || sharer.SocketID != "user-3" {
		t.Fatalf("应存在 user-3 的活跃房主会话: %+v err=%v", sharer, err)
	}

	// 第二个登录用户不能再接管
	other := newTestSocket(env, "user-4", UserPrincipal(4, RoleUser, "u4", ""))
	if res, err := env.svc.RegisterHost(ctx, other.ID, "ROOMORPH", 4); err != nil || res != nil {
		t.Fatalf("已有房主的房间不应被他人接管: res=%+v err=%v", res, err)
	}
	room, _ = env.svc.Rooms.FindByRoomID(ctx, "ROOMORPH")
	if room.OwnerUserID == nil || *room.OwnerUserID != 3 {
		t.Fatalf("房主归属被意外改写: %+v", room.OwnerUserID)
	}
}

func TestCLIConnectionCannotJoinRooms(t *testing.T) {
	env := newTestEnv(t)
	env.insertRoom(t, "ROOMCLII", int64p(1), 10, false)

	cli := newTestSocket(env, "cli-sock", CLIPrincipal())
	resp := callAck(func(ack func(...any)) {
		env.svc.handleRequestJoin(cli, jsonArgs(map[string]any{"roomId": "ROOMCLII"}), ack)
	})
	if resp.Success || resp.Message != "请先登录或获取游客身份" {
		t.Fatalf("CLI 连接不应通过房间加入校验: %+v", resp)
	}
	if n := activeSessionCount(t, env, "cli-sock"); n != 0 {
		t.Fatalf("CLI 连接不应写入会话，实际 %d", n)
	}
	// 无身份（既无 userId 也无 guestId）的主体同样拒绝
	anonymous := newTestSocket(env, "anon", UserPrincipal(0, RoleGuest, "", ""))
	resp = callAck(func(ack func(...any)) {
		env.svc.handleRequestJoin(anonymous, jsonArgs(map[string]any{"roomId": "ROOMCLII"}), ack)
	})
	if resp.Success {
		t.Fatalf("无身份主体不应被准入: %+v", resp)
	}
	if n := activeSessionCount(t, env, "anon"); n != 0 {
		t.Fatalf("无身份主体不应产生会话行，实际 %d", n)
	}
}

func TestJoinPasswordNormalization(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMPASS", int64p(1), 10, false)
	host := newTestSocket(env, "host-pass", UserPrincipal(1, RoleUser, "host", ""))
	if res, err := env.svc.RegisterHost(ctx, host.ID, "ROOMPASS", 1); err != nil || res == nil {
		t.Fatalf("注册房主失败: res=%+v err=%v", res, err)
	}
	hash, err := bcrypt.GenerateFromPassword([]byte("secret"), bcrypt.MinCost)
	if err != nil {
		t.Fatalf("生成密码哈希失败: %v", err)
	}
	if _, err := env.db.Exec(`UPDATE "room" SET "password"=? WHERE "roomId"='ROOMPASS'`, string(hash)); err != nil {
		t.Fatalf("写入房间密码失败: %v", err)
	}

	// 输入首尾空白按同一口径归一化后应通过
	viewer := newTestSocket(env, "viewer-p", UserPrincipal(9, RoleUser, "alice", ""))
	resp := callAck(func(ack func(...any)) {
		env.svc.handleRequestJoin(viewer, jsonArgs(map[string]any{
			"roomId": "ROOMPASS", "password": "  secret  ",
		}), ack)
	})
	if !resp.Success {
		t.Fatalf("带首尾空白的正确密码应通过: %+v", resp)
	}

	// 错误密码保持明确文案，便于前端切到密码重输状态
	wrong := newTestSocket(env, "viewer-w", UserPrincipal(10, RoleUser, "bob", ""))
	resp = callAck(func(ack func(...any)) {
		env.svc.handleRequestJoin(wrong, jsonArgs(map[string]any{
			"roomId": "ROOMPASS", "password": "wrong",
		}), ack)
	})
	if resp.Success || !strings.Contains(resp.Message, "密码错误") {
		t.Fatalf("错误密码应被拒并提示密码错误: %+v", resp)
	}
}

func TestAckJoinFailureMapsAlreadyInRoomCode(t *testing.T) {
	resp := callAck(func(ack func(...any)) {
		ackJoinFailure(ack, ErrAlreadyInRoom)
	})
	if resp.Success || resp.Code != "ALREADY_IN_ROOM" {
		t.Fatalf("ErrAlreadyInRoom 应映射为 ALREADY_IN_ROOM 错误码: %+v", resp)
	}
	resp = callAck(func(ack func(...any)) {
		ackJoinFailure(ack, ErrRoomFull)
	})
	if resp.Code != "" || resp.Message != "房间观看人数已达上限" {
		t.Fatalf("满员错误应给出明确文案: %+v", resp)
	}
}

func TestKickViewerRevokesApprovalAndCleansStaleSession(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMKICK", int64p(1), 10, true)
	if _, err := env.db.Exec(`UPDATE "room" SET "approvedViewers"='[6,7]' WHERE "roomId"='ROOMKICK'`); err != nil {
		t.Fatalf("写入审批白名单失败: %v", err)
	}

	uid6 := int64(6)
	env.hub.online["v6"] = true
	if err := env.svc.Sessions.Create(ctx, &store.Session{
		RoomID: "ROOMKICK", SocketID: "v6", Role: store.SessionRoleViewer, UserID: &uid6,
	}); err != nil {
		t.Fatalf("创建会话失败: %v", err)
	}
	ok, err := env.svc.kickViewer(ctx, "ROOMKICK", "v6")
	if err != nil || !ok {
		t.Fatalf("踢出在线观众失败: ok=%v err=%v", ok, err)
	}
	kicked := lastMapPayload(t, env.hub, "v6|viewer-kicked")
	if kicked["roomId"] != "ROOMKICK" {
		t.Fatalf("viewer-kicked 缺 roomId: %#v", kicked)
	}
	if n := activeSessionCount(t, env, "v6"); n != 0 {
		t.Fatalf("踢出后仍存在活跃会话: %d", n)
	}
	room, _ := env.svc.Rooms.FindByRoomID(ctx, "ROOMKICK")
	if ids := parseIDList(room.ApprovedViewers); len(ids) != 1 || ids[0] != 7 {
		t.Fatalf("被踢用户应从审批白名单移除: raw=%q", room.ApprovedViewers)
	}

	// 残留会话的连接已不在线：仍要能清理并撤销审批
	uid7 := int64(7)
	if err := env.svc.Sessions.Create(ctx, &store.Session{
		RoomID: "ROOMKICK", SocketID: "v7", Role: store.SessionRoleViewer, UserID: &uid7,
	}); err != nil {
		t.Fatalf("创建残留会话失败: %v", err)
	}
	env.hub.online["v7"] = false
	env.hub.direct = nil
	ok, err = env.svc.kickViewer(ctx, "ROOMKICK", "v7")
	if err != nil || !ok {
		t.Fatalf("踢出残留会话失败: ok=%v err=%v", ok, err)
	}
	if env.hub.hasDirect("v7", "viewer-kicked") {
		t.Fatal("离线连接不应收到 viewer-kicked")
	}
	if n := activeSessionCount(t, env, "v7"); n != 0 {
		t.Fatalf("残留会话未被结束: %d", n)
	}
	room, _ = env.svc.Rooms.FindByRoomID(ctx, "ROOMKICK")
	if ids := parseIDList(room.ApprovedViewers); len(ids) != 0 {
		t.Fatalf("残留会话用户的审批记录应被移除: raw=%q", room.ApprovedViewers)
	}
}

func TestConcurrentAdmitViewerKeepsSingleActiveSession(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMRACE1", int64p(1), 10, false)
	env.insertRoom(t, "ROOMRACE2", int64p(2), 10, false)
	env.hub.online["racer"] = true

	rooms := []string{"ROOMRACE1", "ROOMRACE2"}
	errCh := make(chan error, 16)
	for i := 0; i < 16; i++ {
		roomID := rooms[i%2]
		go func(roomID string) {
			_, err := env.svc.AdmitViewer(ctx, "racer", roomID, int64p(9), nil)
			errCh <- err
		}(roomID)
	}
	for i := 0; i < 16; i++ {
		if err := <-errCh; err != nil {
			t.Fatalf("并发准入返回意外错误: %v", err)
		}
	}
	if n := activeSessionCount(t, env, "racer"); n != 1 {
		t.Fatalf("并发准入后活跃会话 = %d, want 1", n)
	}
}
