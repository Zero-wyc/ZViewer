package room

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
)

// Live2D 悬浮层同步通道的测试：权限、房间隔离、补拉与数值钳制
//
// 用例直接调 handler 与 store，不起 socket

func l2dArgs(t *testing.T, raw string) []json.RawMessage {
	t.Helper()
	return []json.RawMessage{json.RawMessage(raw)}
}

func l2dSession(t *testing.T, env *testEnv, roomID, socketID, role string) {
	t.Helper()
	if err := env.svc.Sessions.Create(context.Background(), &store.Session{
		RoomID: roomID, SocketID: socketID, Role: role, UserID: int64p(1),
	}); err != nil {
		t.Fatalf("创建会话失败: %v", err)
	}
}

// 1) 没声明模型的连接发指针整条丢弃，不能凭空造出模型
func TestLive2DStateDroppedWithoutConfig(t *testing.T) {
	env := newTestEnv(t)
	sc := &sio.Socket{ID: "s-attacker"}

	env.svc.handleLive2DState(sc, l2dArgs(t, `{"roomId":"ROOML2D1","x":0.5,"y":0.5,"a":1.7}`))
	env.svc.FlushLive2D()

	if n := env.svc.Live2DCount("ROOML2D1"); n != 0 {
		t.Fatalf("未声明的连接不应产生模型，实际 %d 个", n)
	}
	if len(env.hub.rooms) != 0 {
		t.Fatalf("未声明的连接不应产生广播，实际 %v", env.hub.rooms)
	}
}

// 2) payload 里的 sid 无效，越界数值钳制
func TestLive2DClampAndNoSpoof(t *testing.T) {
	env := newTestEnv(t)
	if !env.svc.Live2DSet("ROOML2D2", live2dMember{
		SocketID: "s1", Name: "Alice", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	}) {
		t.Fatal("写入模型失败")
	}

	env.svc.handleLive2DState(&sio.Socket{ID: "s1"},
		l2dArgs(t, `{"roomId":"ROOML2D2","sid":"victim","x":5,"y":-1,"a":99}`))

	snap := env.svc.Live2DSnapshot("ROOML2D2")
	if len(snap) != 1 {
		t.Fatalf("只应有一个模型，实际 %d 个（伪造的 sid 被当成了新成员？）", len(snap))
	}
	m := snap[0]
	if m.SocketID != "s1" {
		t.Fatalf("身份必须取连接 id，实际 %s", m.SocketID)
	}
	if m.X != 1 || m.Y != 0 {
		t.Fatalf("坐标未钳制：x=%v y=%v", m.X, m.Y)
	}
	if m.AR != 6 {
		t.Fatalf("宽高比未钳制：%v", m.AR)
	}
}

// 3) 一个房间的变更不出现在另一个房间的 patch 里
func TestLive2DPatchIsolatedByRoom(t *testing.T) {
	env := newTestEnv(t)
	env.hub.members["ROOM_A"] = []string{"s1"}
	env.hub.members["ROOM_B"] = []string{"s2"}

	env.svc.Live2DSet("ROOM_A", live2dMember{SocketID: "s1", Name: "A", Kind: "builtin", ModelID: "hiyori", Scale: 1})
	env.svc.Live2DSet("ROOM_B", live2dMember{SocketID: "s2", Name: "B", Kind: "builtin", ModelID: "hiyori", Scale: 1})
	env.svc.FlushLive2D() // 排掉两条 add，只观察后续变更

	mark := len(env.hub.rooms)
	env.svc.Live2DUpdateState("ROOM_A", "s1", live2dStateUpdate{X: 0.4, Y: 0.6, AR: 1.7}, time.Now())
	env.svc.FlushLive2D()

	for _, e := range env.hub.rooms[mark:] {
		if strings.HasPrefix(e, "ROOM_B|") {
			t.Fatalf("B 房没有变更却收到了广播：%v", env.hub.rooms[mark:])
		}
	}
	if !env.hub.hasRoomEvent("ROOM_A", "live2d-patch") {
		t.Fatal("A 房的变更没有广播")
	}
}

// 4) 补拉只回给发起者，且只含本房间的模型
func TestLive2DSnapshotOnRequest(t *testing.T) {
	env := newTestEnv(t)
	l2dSession(t, env, "ROOM_S", "s9", store.SessionRoleViewer)

	env.svc.Live2DSet("ROOM_S", live2dMember{SocketID: "s1", Name: "A", Kind: "builtin", ModelID: "hiyori", Scale: 1})
	env.svc.Live2DSet("ROOM_S", live2dMember{SocketID: "s2", Name: "B", Kind: "builtin", ModelID: "haru", Scale: 1})
	env.svc.Live2DSet("ROOM_OTHER", live2dMember{SocketID: "s3", Name: "C", Kind: "builtin", ModelID: "mao", Scale: 1})

	env.svc.handleLive2DRequest(&sio.Socket{ID: "s9"}, l2dArgs(t, `{"roomId":"ROOM_S"}`))

	if !env.hub.hasDirect("s9", "live2d-snapshot") {
		t.Fatal("应向发起者定向回发快照")
	}
	var got live2dSnapshotOut
	for _, p := range env.hub.payloads["s9|live2d-snapshot"] {
		if v, ok := p.(live2dSnapshotOut); ok {
			got = v
		}
	}
	if len(got.Models) != 2 {
		t.Fatalf("快照应含本房间 2 个模型，实际 %d 个", len(got.Models))
	}
	for _, row := range got.Models {
		if sid, _ := row[0].(string); sid == "s3" {
			t.Fatal("快照里混进了别的房间的模型")
		}
	}
}

// 5) 自定义模型只开给房主，观众只能选内置模型
func TestLive2DURLLimitedToHost(t *testing.T) {
	env := newTestEnv(t)
	l2dSession(t, env, "ROOM_H", "s-viewer", store.SessionRoleViewer)
	l2dSession(t, env, "ROOM_H", "s-host", store.SessionRoleSharer)

	var viewerAck AckResponse
	env.svc.handleLive2DConfig(&sio.Socket{ID: "s-viewer"},
		l2dArgs(t, `{"roomId":"ROOM_H","action":"set","kind":"url","modelId":"https://example.com/a.model3.json"}`),
		func(v ...any) {
			if len(v) > 0 {
				viewerAck, _ = v[0].(AckResponse)
			}
		})
	if viewerAck.Success {
		t.Fatal("观众不应能设置 URL 模型")
	}
	if n := env.svc.Live2DCount("ROOM_H"); n != 0 {
		t.Fatalf("被拒绝的声明不应落库，实际 %d 个", n)
	}

	var hostAck AckResponse
	env.svc.handleLive2DConfig(&sio.Socket{ID: "s-host"},
		l2dArgs(t, `{"roomId":"ROOM_H","action":"set","kind":"url","modelId":"https://example.com/a.model3.json"}`),
		func(v ...any) {
			if len(v) > 0 {
				hostAck, _ = v[0].(AckResponse)
			}
		})
	if !hostAck.Success {
		t.Fatalf("房主应能设置 URL 模型：%+v", hostAck)
	}
	if n := env.svc.Live2DCount("ROOM_H"); n != 1 {
		t.Fatalf("房主的模型应已写入，实际 %d 个", n)
	}

	// 非 http(s) scheme 一律拒绝
	if got := validateLive2DModelURL("javascript:alert(1)"); got == "" {
		t.Fatal("javascript: 必须被拒")
	}
	if got := validateLive2DModelURL("/live2d/models/hiyori/hiyori.model3.json"); got != "" {
		t.Fatalf("同源路径应放行，实际：%s", got)
	}
}

// 6) 房间模型库是共享资源：观众也能选，但模型必须真实存在
func TestLive2DRoomModelSelectableByViewer(t *testing.T) {
	env := newTestEnv(t)
	l2dSession(t, env, "ROOM_R", "s-viewer", store.SessionRoleViewer)
	// 模型库全服共享，checker 只认 modelId
	env.svc.SetLive2DModelChecker(func(modelID string) bool {
		return modelID == "hiyori-abc123"
	})

	var missingAck AckResponse
	env.svc.handleLive2DConfig(&sio.Socket{ID: "s-viewer"},
		l2dArgs(t, `{"roomId":"ROOM_R","action":"set","kind":"room","modelId":"nope-000000"}`),
		func(v ...any) {
			if len(v) > 0 {
				missingAck, _ = v[0].(AckResponse)
			}
		})
	if missingAck.Success {
		t.Fatal("不存在的房间模型不应放行")
	}

	var okAck AckResponse
	env.svc.handleLive2DConfig(&sio.Socket{ID: "s-viewer"},
		l2dArgs(t, `{"roomId":"ROOM_R","action":"set","kind":"room","modelId":"hiyori-abc123"}`),
		func(v ...any) {
			if len(v) > 0 {
				okAck, _ = v[0].(AckResponse)
			}
		})
	if !okAck.Success {
		t.Fatalf("观众应能选房间模型：%+v", okAck)
	}
	list := env.svc.Live2DSnapshot("ROOM_R")
	if len(list) != 1 || list[0].Kind != "room" {
		t.Fatalf("房间模型应已写入，实际 %+v", list)
	}
}

// 7) 表情只在声明模型后广播，且受 120ms 门限限制
func TestLive2DActionBroadcast(t *testing.T) {
	env := newTestEnv(t)
	env.svc.Live2DSet("ROOM_E", live2dMember{
		SocketID: "s1", Name: "Alice", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})

	env.svc.handleLive2DAction(&sio.Socket{ID: "s1"}, l2dArgs(t, `{"roomId":"ROOM_E","e":2}`))
	if len(env.hub.rooms) != 1 || env.hub.rooms[0] != "ROOM_E|live2d-action" {
		t.Fatalf("应广播一条 live2d-action，实际 %v", env.hub.rooms)
	}
	out, _ := env.hub.payloads["ROOM_E|live2d-action"][0].(live2dActionOut)
	if out.SID != "s1" || out.E == nil || *out.E != 2 {
		t.Fatalf("广播内容不对：%+v", out)
	}
	if out.G != "" || out.I != nil {
		t.Fatalf("表情帧不该带动作组：%+v", out)
	}

	// 120ms 内的第二条丢弃
	env.svc.handleLive2DAction(&sio.Socket{ID: "s1"}, l2dArgs(t, `{"roomId":"ROOM_E","e":3}`))
	if len(env.hub.rooms) != 1 {
		t.Fatalf("门限内的第二条不应广播，实际 %v", env.hub.rooms)
	}

	// 未声明模型的连接整条丢弃
	env.svc.handleLive2DAction(&sio.Socket{ID: "s-stranger"}, l2dArgs(t, `{"roomId":"ROOM_E","e":1}`))
	if len(env.hub.rooms) != 1 {
		t.Fatalf("非成员不应广播，实际 %v", env.hub.rooms)
	}

	// 越界或缺失下标丢弃；0 是合法值
	for _, raw := range []string{`{"roomId":"ROOM_E","e":-1}`, `{"roomId":"ROOM_E","e":64}`, `{"roomId":"ROOM_E"}`} {
		env.svc.handleLive2DAction(&sio.Socket{ID: "s1"}, l2dArgs(t, raw))
	}
	if len(env.hub.rooms) != 1 {
		t.Fatalf("越界/缺参不应广播，实际 %v", env.hub.rooms)
	}
}

// 8) 面部姿态带 m/e 才更新，不带则保持原值，越界钳制
func TestLive2DFaceStickyAndClamped(t *testing.T) {
	env := newTestEnv(t)
	env.svc.Live2DSet("ROOM_F", live2dMember{
		SocketID: "s1", Name: "Alice", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})

	env.svc.handleLive2DState(&sio.Socket{ID: "s1"},
		l2dArgs(t, `{"roomId":"ROOM_F","x":0.5,"y":0.5,"a":1.7,"m":0.6,"e":0.2}`))
	m := env.svc.Live2DSnapshot("ROOM_F")[0]
	if m.Mouth != 0.6 || m.Eyes != 0.2 {
		t.Fatalf("面部姿态未写入：mouth=%v eyes=%v", m.Mouth, m.Eyes)
	}

	// 不带面部数据时保持原值，不能当成闭嘴全睁
	base := time.Now().Add(time.Second)
	env.svc.Live2DUpdateState("ROOM_F", "s1", live2dStateUpdate{X: 0.2, Y: 0.3, AR: 1.6}, base)
	m = env.svc.Live2DSnapshot("ROOM_F")[0]
	if m.X != 0.2 {
		t.Fatalf("指针应已更新，实际 x=%v", m.X)
	}
	if m.Mouth != 0.6 || m.Eyes != 0.2 {
		t.Fatalf("不带面部数据时不应改动面部姿态：mouth=%v eyes=%v", m.Mouth, m.Eyes)
	}

	// 越界钳到 0~1
	badMouth, badEyes := 5.0, -3.0
	env.svc.Live2DUpdateState("ROOM_F", "s1", live2dStateUpdate{
		X: 0.2, Y: 0.3, AR: 1.6, Mouth: &badMouth, Eyes: &badEyes,
	}, base.Add(time.Second))
	m = env.svc.Live2DSnapshot("ROOM_F")[0]
	if m.Mouth != 1 || m.Eyes != 0 {
		t.Fatalf("面部姿态未钳制：mouth=%v eyes=%v", m.Mouth, m.Eyes)
	}
}

// 9) 动作 g/i 原样广播；组名不在白名单、下标越界或缺字段一律丢弃
func TestLive2DMotionBroadcast(t *testing.T) {
	env := newTestEnv(t)
	env.svc.Live2DSet("ROOM_M", live2dMember{
		SocketID: "s1", Name: "Alice", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})

	env.svc.handleLive2DAction(&sio.Socket{ID: "s1"}, l2dArgs(t, `{"roomId":"ROOM_M","g":"Idle","i":1}`))
	if len(env.hub.rooms) != 1 || env.hub.rooms[0] != "ROOM_M|live2d-action" {
		t.Fatalf("应广播一条 live2d-action，实际 %v", env.hub.rooms)
	}
	out, _ := env.hub.payloads["ROOM_M|live2d-action"][0].(live2dActionOut)
	if out.SID != "s1" || out.G != "Idle" || out.I == nil || *out.I != 1 {
		t.Fatalf("动作广播内容不对：%+v", out)
	}
	if out.E != nil {
		t.Fatalf("动作帧不该带表情下标：%+v", out)
	}

	// 换一条连接测非法输入，s1 的门限已用掉
	env.svc.Live2DSet("ROOM_M", live2dMember{
		SocketID: "s2", Name: "Bob", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})
	bad := []string{
		`{"roomId":"ROOM_M","g":"Idle 1","i":0}`,
		`{"roomId":"ROOM_M","g":"Idle;drop","i":0}`,
		`{"roomId":"ROOM_M","g":"` + strings.Repeat("A", 33) + `","i":0}`,
		`{"roomId":"ROOM_M","g":"Idle","i":-1}`,
		`{"roomId":"ROOM_M","g":"Idle","i":64}`,
		`{"roomId":"ROOM_M","g":"Idle"}`,
		`{"roomId":"ROOM_M","i":0}`,
	}
	for _, raw := range bad {
		env.svc.handleLive2DAction(&sio.Socket{ID: "s2"}, l2dArgs(t, raw))
	}
	if len(env.hub.rooms) != 1 {
		t.Fatalf("非法动作不应广播，实际 %v", env.hub.rooms)
	}
}

// 10) 不在动捕时 u 行 4 项，动捕中才追加 m/e
//
// 客户端靠面部字段是否存在决定是否接管眼睛，服务端不能无条件补 0/1
func TestLive2DStateRowFaceOptional(t *testing.T) {
	env := newTestEnv(t)
	env.hub.members["ROOM_U"] = []string{"s1"}
	env.svc.Live2DSet("ROOM_U", live2dMember{
		SocketID: "s1", Name: "Alice", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})
	env.svc.FlushLive2D() // 排掉 add

	lastUpd := func() [][]any {
		t.Helper()
		list := env.hub.payloads["ROOM_U|live2d-patch"]
		if len(list) == 0 {
			t.Fatal("没有下发 patch")
		}
		patch, ok := list[len(list)-1].(live2dPatchOut)
		if !ok {
			t.Fatalf("payload 类型不对：%T", list[len(list)-1])
		}
		return patch.Upd
	}

	env.svc.Live2DUpdateState("ROOM_U", "s1", live2dStateUpdate{X: 0.3, Y: 0.4, AR: 1.7}, time.Now())
	env.svc.FlushLive2D()
	upd := lastUpd()
	if len(upd) != 1 || len(upd[0]) != 4 {
		t.Fatalf("不在动捕时 u 行应为 4 项，实际 %v", upd)
	}

	mouth, eyes := 0.5, 0.3
	env.svc.Live2DUpdateState("ROOM_U", "s1", live2dStateUpdate{
		X: 0.31, Y: 0.41, AR: 1.7, Mouth: &mouth, Eyes: &eyes,
	}, time.Now().Add(time.Second))
	env.svc.FlushLive2D()
	upd = lastUpd()
	// m/e 后固定跟三项姿态，共 9 项；未上报 pose 时取中性值 0.5
	if len(upd) != 1 || len(upd[0]) != 9 {
		t.Fatalf("动捕中 u 行应带 m/e 与三项姿态（9 项），实际 %v", upd)
	}
	if got := upd[0][4]; got != 0.5 {
		t.Fatalf("m 值不对：%v", got)
	}
	if got := upd[0][5]; got != 0.3 {
		t.Fatalf("e 值不对：%v", got)
	}
	for i := 6; i < 9; i++ {
		if got := upd[0][i]; got != live2dDefaultPose {
			t.Fatalf("第 %d 项应为中性 %v，实际 %v", i, live2dDefaultPose, got)
		}
	}
}

// 10b) 姿态长度不对整条忽略，越界逐项钳制，与 m/e 共享 faceAt 时效
func TestLive2DPoseClampedAndLengthChecked(t *testing.T) {
	env := newTestEnv(t)
	env.hub.members["ROOM_P"] = []string{"s1"}
	env.svc.Live2DSet("ROOM_P", live2dMember{
		SocketID: "s1", Name: "Alice", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})
	env.svc.FlushLive2D() // 排掉 add 行

	mouth, eyes := 0.4, 0.8
	base := time.Now()

	// 长度 2：姿态忽略，m/e 仍生效
	env.svc.Live2DUpdateState("ROOM_P", "s1", live2dStateUpdate{
		X: 0.5, Y: 0.5, AR: 1.7, Mouth: &mouth, Eyes: &eyes,
		Pose: []float64{0.9, 0.1},
	}, base)
	m := env.svc.Live2DSnapshot("ROOM_P")[0]
	if m.Mouth != 0.4 {
		t.Fatalf("m 应生效：%v", m.Mouth)
	}
	if m.Form != live2dDefaultPose || m.Brow != live2dDefaultPose {
		t.Fatalf("长度不对时姿态不应被写入：form=%v brow=%v", m.Form, m.Brow)
	}

	// 正常三项，其中一项越界则逐项钳制
	env.svc.Live2DUpdateState("ROOM_P", "s1", live2dStateUpdate{
		X: 0.5, Y: 0.5, AR: 1.7,
		Pose: []float64{1.7, -0.4, 0.25},
	}, base.Add(time.Second))
	m = env.svc.Live2DSnapshot("ROOM_P")[0]
	if m.Form != 1 || m.Brow != 0 || m.Roll != 0.25 {
		t.Fatalf("姿态未钳制：form=%v brow=%v roll=%v", m.Form, m.Brow, m.Roll)
	}

	// 只有姿态没有 m/e 也算一帧面部数据，u 行带满 9 项
	env.svc.Live2DUpdateState("ROOM_P", "s1", live2dStateUpdate{
		X: 0.5, Y: 0.5, AR: 1.7, Pose: []float64{0.5, 0.5, 0.7},
	}, base.Add(2*time.Second))
	env.svc.FlushLive2D()
	list := env.hub.payloads["ROOM_P|live2d-patch"]
	if len(list) == 0 {
		t.Fatal("没有下发 patch")
	}
	patch := list[len(list)-1].(live2dPatchOut)
	if len(patch.Upd) != 1 || len(patch.Upd[0]) != 9 {
		t.Fatalf("带姿态的 u 行应为 9 项，实际 %v", patch.Upd)
	}
	if got := patch.Upd[0][8]; got != 0.7 {
		t.Fatalf("歪头未下发：%v", got)
	}
}

// 10c) 13 项姿态才带掩码，越界逐项钳制，掩码为 0 时行回到 9 项
//
// 只发 3 项姿态时行长必须仍是 9，否则老客户端按长度分派会解析错
func TestLive2D3DHeadRowAndFlags(t *testing.T) {
	env := newTestEnv(t)
	env.hub.members["ROOM_3D"] = []string{"s1"}
	env.svc.Live2DSet("ROOM_3D", live2dMember{
		SocketID: "s1", Name: "Alice", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})
	env.svc.FlushLive2D()

	lastRow := func() []any {
		t.Helper()
		list := env.hub.payloads["ROOM_3D|live2d-patch"]
		if len(list) == 0 {
			t.Fatal("没有下发 patch")
		}
		patch, ok := list[len(list)-1].(live2dPatchOut)
		if !ok {
			t.Fatalf("payload 类型不对：%T", list[len(list)-1])
		}
		if len(patch.Upd) != 1 {
			t.Fatalf("应有 1 行增量，实际 %v", patch.Upd)
		}
		return patch.Upd[0]
	}

	base := time.Now()
	mouth, eyes := 0.4, 0.9
	env.svc.Live2DUpdateState("ROOM_3D", "s1", live2dStateUpdate{
		X: 0.5, Y: 0.5, AR: 1.7, Mouth: &mouth, Eyes: &eyes,
		// [form, brow, roll, headX, headY, offX, offY, depth, gazeX, gazeY, eyeL, eyeR, flags]
		Pose: []float64{0.5, 0.5, 0.5, 1.6, 0.2, 0.5, 0.5, 0.4, 0.7, 0.3, 0.2, 0.9, 3},
	}, base)

	m := env.svc.Live2DSnapshot("ROOM_3D")[0]
	if m.HeadX != 1 {
		t.Fatalf("偏航应钳到 1：%v", m.HeadX)
	}
	if m.PoseFlags != 3 {
		t.Fatalf("掩码应为 3：%v", m.PoseFlags)
	}

	env.svc.FlushLive2D()
	row := lastRow()
	if len(row) != 19 {
		t.Fatalf("开 3D 时 u 行应为 19 项，实际 %d 项：%v", len(row), row)
	}
	if got, ok := row[9].(float64); !ok || got != 1 {
		t.Fatalf("偏航未钳制下发：%v", row[9])
	}
	if got, ok := row[12].(float64); !ok || got != 0.5 {
		t.Fatalf("视差 X 应为 0.5：%v", row[12])
	}
	if got, ok := row[18].(int); !ok || got != 3 {
		t.Fatalf("掩码未下发：%v", row[18])
	}

	// 只发 3 项姿态时掩码归零，行长回到 9
	env.svc.Live2DUpdateState("ROOM_3D", "s1", live2dStateUpdate{
		X: 0.5, Y: 0.5, AR: 1.7, Pose: []float64{0.5, 0.5, 0.7},
	}, base.Add(time.Second))
	env.svc.FlushLive2D()
	row = lastRow()
	if len(row) != 9 {
		t.Fatalf("老客户端姿态应下发 9 项，实际 %d 项：%v", len(row), row)
	}
	if m := env.svc.Live2DSnapshot("ROOM_3D")[0]; m.PoseFlags != 0 {
		t.Fatalf("没带掩码时应归零，实际 %v", m.PoseFlags)
	}
}

// 11) 只有房主能改房间角色策略，只带一个字段时其余保持不动
func TestLive2DPolicyHostOnlyAndMerge(t *testing.T) {
	env := newTestEnv(t)
	l2dSession(t, env, "ROOM_P", "s-host", store.SessionRoleSharer)
	l2dSession(t, env, "ROOM_P", "s-viewer", store.SessionRoleViewer)

	emit := func(socketID, raw string) AckResponse {
		t.Helper()
		var ack AckResponse
		env.svc.handleLive2DPolicySet(&sio.Socket{ID: socketID}, l2dArgs(t, raw),
			func(v ...any) {
				if len(v) > 0 {
					ack, _ = v[0].(AckResponse)
				}
			})
		return ack
	}

	if ack := emit("s-viewer", `{"roomId":"ROOM_P","allowFace":false}`); ack.Success {
		t.Fatal("观众不应能改房间角色策略")
	}
	if p := env.svc.Live2DPolicy("ROOM_P"); !p.AllowFace || !p.ShowToViewers {
		t.Fatalf("被拒绝的请求不应改动策略：%+v", p)
	}

	if ack := emit("s-host", `{"roomId":"ROOM_P","allowFace":false}`); !ack.Success {
		t.Fatalf("房主应能改策略：%+v", ack)
	}
	p := env.svc.Live2DPolicy("ROOM_P")
	if p.AllowFace {
		t.Fatal("allowFace 应已关闭")
	}
	if !p.ShowToViewers || p.Unified {
		t.Fatalf("没提到的字段应保持默认：%+v", p)
	}
	if !env.hub.hasRoomEvent("ROOM_P", "live2d-policy") {
		t.Fatal("策略变更应广播给全房间")
	}
}

// 12) 统一角色必须选存在的模型，切换后进房快照也带策略
func TestLive2DPolicyUnifiedModel(t *testing.T) {
	env := newTestEnv(t)
	l2dSession(t, env, "ROOM_U2", "s-host", store.SessionRoleSharer)
	env.svc.SetLive2DModelChecker(func(modelID string) bool {
		return modelID == "m-ok"
	})

	emit := func(raw string) AckResponse {
		t.Helper()
		var ack AckResponse
		env.svc.handleLive2DPolicySet(&sio.Socket{ID: "s-host"}, l2dArgs(t, raw),
			func(v ...any) {
				if len(v) > 0 {
					ack, _ = v[0].(AckResponse)
				}
			})
		return ack
	}

	if ack := emit(`{"roomId":"ROOM_U2","unified":true}`); ack.Success {
		t.Fatal("打开统一角色但没选模型应被拒")
	}
	if ack := emit(`{"roomId":"ROOM_U2","unified":true,"unifiedKind":"room","unifiedId":"nope"}`); ack.Success {
		t.Fatal("不存在的房间模型应被拒")
	}
	if ack := emit(`{"roomId":"ROOM_U2","unified":true,"unifiedKind":"room","unifiedId":"m-ok"}`); !ack.Success {
		t.Fatalf("合法的统一模型应放行：%+v", ack)
	}
	p := env.svc.Live2DPolicy("ROOM_U2")
	if !p.Unified || p.UnifiedKind != "room" || p.UnifiedID != "m-ok" {
		t.Fatalf("统一模型没写进去：%+v", p)
	}

	// 进房快照必须带策略，否则新人看到的是各显示各的
	env.svc.handleLive2DRequest(&sio.Socket{ID: "s-host"}, l2dArgs(t, `{"roomId":"ROOM_U2"}`))
	var snap live2dSnapshotOut
	for _, item := range env.hub.payloads["s-host|live2d-snapshot"] {
		if v, ok := item.(live2dSnapshotOut); ok {
			snap = v
		}
	}
	if !snap.Policy.Unified || snap.Policy.UnifiedID != "m-ok" {
		t.Fatalf("快照没带策略：%+v", snap.Policy)
	}
}

// 13) 拖拽偏移本人可写、越界钳制、走独立的 d 行，快照也带
//
// d 行不能挤进 u 行：u 行靠第 5 项是否存在判断是否接管嘴和眼
func TestLive2DDragSync(t *testing.T) {
	env := newTestEnv(t)
	env.hub.members["ROOM_DRAG"] = []string{"s1", "s2"}
	for _, sid := range []string{"s1", "s2"} {
		env.svc.Live2DSet("ROOM_DRAG", live2dMember{
			SocketID: sid, Name: sid, Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
		})
	}
	env.svc.FlushLive2D() // 排掉 add

	lastPatch := func() live2dPatchOut {
		t.Helper()
		list := env.hub.payloads["ROOM_DRAG|live2d-patch"]
		if len(list) == 0 {
			t.Fatal("没有下发 patch")
		}
		patch, ok := list[len(list)-1].(live2dPatchOut)
		if !ok {
			t.Fatalf("payload 类型不对：%T", list[len(list)-1])
		}
		return patch
	}

	// 未声明模型的连接写不进偏移
	env.svc.handleLive2DDrag(&sio.Socket{ID: "s-intruder"},
		l2dArgs(t, `{"roomId":"ROOM_DRAG","x":0.2,"y":-0.2}`))
	env.svc.FlushLive2D()
	if rows := lastPatch(); len(rows.Drag) != 0 {
		t.Fatalf("未声明的连接不应写着偏移：%v", rows.Drag)
	}

	// 本人拖动只出 d 行，u 行保持干净
	env.svc.handleLive2DDrag(&sio.Socket{ID: "s1"},
		l2dArgs(t, `{"roomId":"ROOM_DRAG","x":0.2,"y":-0.3}`))
	env.svc.FlushLive2D()
	patch := lastPatch()
	if len(patch.Drag) != 1 || len(patch.Drag[0]) != 3 {
		t.Fatalf("应有一条三元的 d 行，实际 %v", patch.Drag)
	}
	if patch.Drag[0][0] != "s1" || patch.Drag[0][1] != 0.2 || patch.Drag[0][2] != -0.3 {
		t.Fatalf("d 行内容不对：%v", patch.Drag[0])
	}
	if len(patch.Upd) != 0 {
		t.Fatalf("只拖位置不该发 u 行：%v", patch.Upd)
	}

	// 越界钳制与 40ms 频控：直接调 store 并给定时间，避免 sleep
	st := env.svc.live2d
	base := time.Now().Add(2 * time.Second)
	if !st.SetDrag("ROOM_DRAG", "s1", 1.0, -2.0, base) {
		t.Fatal("第一次拖拽应写入")
	}
	if st.SetDrag("ROOM_DRAG", "s1", 0.1, 0.0, base.Add(10*time.Millisecond)) {
		t.Fatal("40ms 内的重复上报应被丢弃")
	}
	env.svc.FlushLive2D()
	patch = lastPatch()
	if len(patch.Drag) != 1 {
		t.Fatalf("应只有一条 d 行，实际 %v", patch.Drag)
	}
	// x 钳到上限，向下只留 0.10 余量，y 钳到下限
	if patch.Drag[0][1] != live2dDragXLimit || patch.Drag[0][2] != live2dDragYMin {
		t.Fatalf("越界没有钳制：%v", patch.Drag[0])
	}

	// 快照必须带偏移，新进房的人才能看到别人挪过的位置
	snap := env.svc.Live2DSnapshot("ROOM_DRAG")
	for _, m := range snap {
		if m.SocketID != "s1" {
			continue
		}
		row := live2dRow(m)
		// 16 项是老形状，末尾追加了 3D 头部/眼球九项与可用性掩码
		if len(row) != 26 {
			t.Fatalf("整行应为 26 项（拖拽偏移 + 三项姿态 + 3D/眼球 + 掩码），实际 %d 项", len(row))
		}
		if row[11] != live2dDragXLimit || row[12] != live2dDragYMin {
			t.Fatalf("整行第 11/12 项应是拖拽偏移，实际 %v", row[11:13])
		}
		if row[13] != live2dDefaultPose || row[14] != live2dDefaultPose || row[15] != live2dDefaultPose {
			t.Fatalf("整行第 13~15 项应是中性姿态，实际 %v", row[13:16])
		}
	}
}

// 10c) 隐藏再显示应回到原排位
//
// 排位决定站位，掉到队尾会被挤出前 N 个渲染名额
func TestLive2DReappearKeepsSlot(t *testing.T) {
	env := newTestEnv(t)
	const room = "ROOM_ORD"
	for _, id := range []string{"s1", "s2", "s3"} {
		if !env.svc.Live2DSet(room, live2dMember{
			SocketID: id, Name: id, Kind: "builtin", ModelID: "hiyori", Scale: 1,
		}) {
			t.Fatalf("声明 %s 失败", id)
		}
	}
	before := map[string]int64{}
	for _, m := range env.svc.Live2DSnapshot(room) {
		before[m.SocketID] = m.Ord
	}

	// s2 隐藏，服务端即移除名册条目
	if !env.svc.Live2DRemove(room, "s2") {
		t.Fatal("移除 s2 失败")
	}
	// 再显示
	if !env.svc.Live2DSet(room, live2dMember{
		SocketID: "s2", Name: "s2", Kind: "builtin", ModelID: "hiyori", Scale: 1,
	}) {
		t.Fatal("重新声明 s2 失败")
	}

	var got int64
	for _, m := range env.svc.Live2DSnapshot(room) {
		if m.SocketID == "s2" {
			got = m.Ord
		}
	}
	if got != before["s2"] {
		t.Fatalf("重新显示后应回到原排位 %d，实际 %d", before["s2"], got)
	}
}

func TestHostLeaveRemovesLive2DModel(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	const roomID = "ROOM_HOST_LEAVE_L2D"
	const socketID = "host-l2d"
	env.insertRoom(t, roomID, int64p(1), 10, false)
	if _, err := env.svc.RegisterHost(ctx, socketID, roomID, 1); err != nil {
		t.Fatalf("注册房主失败: %v", err)
	}
	if !env.svc.Live2DSet(roomID, live2dMember{
		SocketID: socketID, Name: "Host", Kind: "builtin", ModelID: "hiyori", Scale: 1,
	}) {
		t.Fatal("设置房主模型失败")
	}

	var ack AckResponse
	env.svc.handleHostLeave(&sio.Socket{ID: socketID}, func(values ...any) {
		if len(values) > 0 {
			ack, _ = values[0].(AckResponse)
		}
	})
	if !ack.Success {
		t.Fatalf("房主离开失败: %+v", ack)
	}
	if env.svc.Live2DHas(roomID, socketID) {
		t.Fatal("房主主动离开后仍保留 Live2D 模型")
	}
	if !env.hub.hasRoomEvent(roomID, "live2d-patch") {
		t.Fatal("未广播房主 Live2D 移除事件")
	}
	var patch live2dPatchOut
	for _, payload := range env.hub.payloads[roomID+"|live2d-patch"] {
		if value, ok := payload.(live2dPatchOut); ok {
			patch = value
		}
	}
	if len(patch.Rem) != 1 || patch.Rem[0] != socketID {
		t.Fatalf("移除 patch 不正确: %+v", patch)
	}
	if len(env.hub.left) != 1 || env.hub.left[0] != socketID+"|"+roomID {
		t.Fatalf("房主连接未离开房间: %v", env.hub.left)
	}
}

// 10d) 中间空出的排位要被下一个声明者复用
//
// 否则 ord 只增不减，超过渲染名额后就轮不到自己
func TestLive2DOrdReusesGap(t *testing.T) {
	env := newTestEnv(t)
	const room = "ROOM_ORD2"
	for _, id := range []string{"s1", "s2", "s3"} {
		env.svc.Live2DSet(room, live2dMember{
			SocketID: id, Name: id, Kind: "builtin", ModelID: "hiyori", Scale: 1,
		})
	}
	// 腾出中间那一格
	env.svc.Live2DRemove(room, "s2")
	env.svc.Live2DSet(room, live2dMember{
		SocketID: "s4", Name: "s4", Kind: "builtin", ModelID: "hiyori", Scale: 1,
	})

	var ord int64
	for _, m := range env.svc.Live2DSnapshot(room) {
		if m.SocketID == "s4" {
			ord = m.Ord
		}
	}
	if ord != 2 {
		t.Fatalf("新人应填进空出来的 2 号位，实际 %d", ord)
	}
}

// 11) 一个用户只能有一个角色
//
// 归并按 Identity（登录用户 userId / 游客 guestId），新连接顶替旧记录并接住旧排位，
// 旧 socket 以 rem 行下发
func TestLive2DOneModelPerUser(t *testing.T) {
	env := newTestEnv(t)
	const room = "ROOM_ONE_PER_USER"
	env.hub.members[room] = []string{"s-old", "s-new"}

	env.svc.Live2DSet(room, live2dMember{
		SocketID: "s-old", Identity: "u:7", Name: "Alice",
		Kind: "builtin", ModelID: "hiyori", Scale: 1,
	})
	env.svc.Live2DSet(room, live2dMember{
		SocketID: "s-new", Identity: "u:7", Name: "Alice",
		Kind: "builtin", ModelID: "hiyori", Scale: 1,
	})

	snap := env.svc.Live2DSnapshot(room)
	if len(snap) != 1 {
		t.Fatalf("同一用户只应有一个角色，实际 %d 个：%+v", len(snap), snap)
	}
	if snap[0].SocketID != "s-new" {
		t.Fatalf("应保留最新的连接，实际 %s", snap[0].SocketID)
	}
	if snap[0].Ord != 1 {
		t.Fatalf("顶替后应接住旧排位 1，实际 %d", snap[0].Ord)
	}

	env.svc.FlushLive2D()
	patches := env.hub.payloads[room+"|live2d-patch"]
	if len(patches) == 0 {
		t.Fatal("顶替后应下发一条 patch")
	}
	patch, ok := patches[len(patches)-1].(live2dPatchOut)
	if !ok {
		t.Fatalf("patch 类型意外：%T", patches[len(patches)-1])
	}
	if len(patch.Rem) != 1 || patch.Rem[0] != "s-old" {
		t.Fatalf("被顶替的旧 socket 应以 rem 行下发，实际 %v", patch.Rem)
	}
}

// 12) 不同用户、无法识别身份的连接之间不得互相顶替
//
// 游客共享 userId=0，不能按它归并
func TestLive2DIdentityDoesNotMergeStrangers(t *testing.T) {
	env := newTestEnv(t)
	const room = "ROOM_IDENT_SPLIT"

	for _, m := range []live2dMember{
		{SocketID: "a", Identity: "u:1", Kind: "builtin", ModelID: "hiyori", Scale: 1},
		{SocketID: "b", Identity: "u:2", Kind: "builtin", ModelID: "hiyori", Scale: 1},
		{SocketID: "c", Identity: "", Kind: "builtin", ModelID: "hiyori", Scale: 1},
		{SocketID: "d", Identity: "", Kind: "builtin", ModelID: "hiyori", Scale: 1},
	} {
		if !env.svc.Live2DSet(room, m) {
			t.Fatalf("声明 %s 失败", m.SocketID)
		}
	}

	if n := env.svc.Live2DCount(room); n != 4 {
		t.Fatalf("不同身份不应互相顶替，实际只剩 %d 个", n)
	}
}

// 13) 身份标识：登录用户按 userId，游客按 guestId，都没有则不归并
func TestLive2DIdentityKey(t *testing.T) {
	cases := []struct {
		name string
		data map[string]any
		want string
	}{
		{"登录用户", map[string]any{"userId": int64(7), "guestId": "g1"}, "u:7"},
		// float64 是 JSON 解码后的常见形态
		{"登录用户（float 形态）", map[string]any{"userId": float64(7)}, "u:7"},
		{"游客共享 userId=0", map[string]any{"userId": int64(0), "guestId": "g1"}, "g:g1"},
		{"只有 guestId", map[string]any{"guestId": "g2"}, "g:g2"},
		{"空身份不归并", map[string]any{"userId": int64(0)}, ""},
		{"无任何身份", map[string]any{}, ""},
	}
	for _, tc := range cases {
		if got := live2dIdentity(&sio.Socket{Data: tc.data}); got != tc.want {
			t.Fatalf("%s: 期望 %q，实际 %q", tc.name, tc.want, got)
		}
	}
}

// 20) 公共库模型被删：用它的成员摘掉并收到原因，统一角色指向它则关闭
//
// 模型库全服共享，清理只能由服务端扫全量名册
func TestLive2DModelRemoved(t *testing.T) {
	env := newTestEnv(t)
	env.hub.members["ROOM_M1"] = []string{"s-user", "s-other"}
	env.hub.members["ROOM_M2"] = []string{"s-far"}

	// 两个房间三个成员，两个用被删的模型
	env.svc.Live2DSet("ROOM_M1", live2dMember{
		SocketID: "s-user", Name: "user", Kind: "room", ModelID: "m-gone", Scale: 1, AR: 1.7,
	})
	env.svc.Live2DSet("ROOM_M1", live2dMember{
		SocketID: "s-other", Name: "other", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})
	env.svc.Live2DSet("ROOM_M2", live2dMember{
		SocketID: "s-far", Name: "far", Kind: "room", ModelID: "m-gone", Scale: 1, AR: 1.7,
	})
	// 另一个房间的统一角色也指向它
	env.svc.setLive2DPolicy("ROOM_M2", live2dPolicy{
		AllowFace: true, ShowToViewers: true,
		Unified: true, UnifiedKind: "room", UnifiedID: "m-gone",
	})

	env.svc.Live2DModelRemoved("m-gone")

	if n := env.svc.Live2DCount("ROOM_M1"); n != 1 {
		t.Fatalf("只应摘掉用被删模型的成员，ROOM_M1 剩 %d 个", n)
	}
	if n := env.svc.Live2DCount("ROOM_M2"); n != 0 {
		t.Fatalf("ROOM_M2 的成员应被摘掉，剩 %d 个", n)
	}
	if !env.svc.Live2DHas("ROOM_M1", "s-other") {
		t.Fatal("用别的模型的人不该被牵连")
	}

	// rem 行带被摘掉的 sid，客户端据此删除画面
	remSeen := false
	for _, item := range env.hub.payloads["ROOM_M1|live2d-patch"] {
		if patch, ok := item.(live2dPatchOut); ok {
			for _, sid := range patch.Rem {
				if sid == "s-user" {
					remSeen = true
				}
			}
		}
	}
	if !remSeen {
		t.Fatal("被摘掉的成员应以 rem 行下发")
	}

	// 只发 rem 用户只会看到角色消失，需同时说明原因
	var notice live2dModelRemovedOut
	for _, item := range env.hub.payloads["ROOM_M1|live2d-model-removed"] {
		if v, ok := item.(live2dModelRemovedOut); ok {
			notice = v
		}
	}
	if notice.ModelID != "m-gone" || notice.RoomID != "ROOM_M1" {
		t.Fatalf("缺少「模型已删除」通知：%+v", notice)
	}
	if !env.hub.hasRoomEvent("ROOM_M2", "live2d-model-removed") {
		t.Fatal("另一个使用中的房间也要收到通知")
	}

	// 统一角色指向已删模型时必须关闭并广播
	p := env.svc.Live2DPolicy("ROOM_M2")
	if p.Unified || p.UnifiedID != "" || p.UnifiedKind != "" {
		t.Fatalf("统一角色应被关闭并清空模型：%+v", p)
	}
	if !env.hub.hasRoomEvent("ROOM_M2", "live2d-policy") {
		t.Fatal("关闭统一角色要广播给房间")
	}
}

// 10c) 语音口型只带 m 的上报走独立通道，不刷 faceAt，下行 5 项
//
// 复用面部通道会让客户端收到 m/e 后连眼睛一起接管
func TestLive2DVoiceMouth(t *testing.T) {
	env := newTestEnv(t)
	env.hub.members["ROOM_V"] = []string{"s1"}
	env.svc.Live2DSet("ROOM_V", live2dMember{
		SocketID: "s1", Name: "Alice", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})
	env.svc.FlushLive2D()

	// 越界值钳制，且不写入面部通道的 Mouth
	loud := 1.7
	env.svc.Live2DUpdateState("ROOM_V", "s1", live2dStateUpdate{
		X: 0.5, Y: 0.5, AR: 1.7, VoiceMouth: &loud,
	}, time.Now())

	m := env.svc.Live2DSnapshot("ROOM_V")[0]
	if m.VoiceMouth != 1 {
		t.Fatalf("语音嘴型未钳制：%v", m.VoiceMouth)
	}
	if !m.faceAt.IsZero() {
		t.Fatal("语音帧不能刷新 faceAt：那等于宣称眼/表情也归动捕管")
	}
	if m.Mouth != 0 {
		t.Fatalf("语音帧不该写面部通道的 Mouth：%v", m.Mouth)
	}

	// 三种状态靠行长区分：4 / 5 / 9 项
	now := time.Now()
	voiceOnly := live2dMember{SocketID: "s1", AR: 1.7, VoiceMouth: 0.4, voiceAt: now}
	if row := live2dStateRow(voiceOnly, now); len(row) != 5 || row[4] != 0.4 {
		t.Fatalf("语音口型行应为 5 项且第 5 项是嘴型：%v", row)
	}

	// 语音过期后回到只有视线
	stale := live2dMember{SocketID: "s1", AR: 1.7, VoiceMouth: 0.4, voiceAt: now.Add(-2 * time.Second)}
	if row := live2dStateRow(stale, now); len(row) != 4 {
		t.Fatalf("语音过期后应只发 4 项：%v", row)
	}

	// 动捕与语音同时新鲜时只发整脸，动捕的嘴更准
	both := live2dMember{
		SocketID: "s1", AR: 1.7,
		Mouth: 0.3, Eyes: 0.9, Form: 0.5, Brow: 0.5, Roll: 0.5, faceAt: now,
		VoiceMouth: 0.8, voiceAt: now,
	}
	row := live2dStateRow(both, now)
	if len(row) != 9 {
		t.Fatalf("动捕新鲜时应发整脸 9 项：%v", row)
	}
	if row[4] != 0.3 {
		t.Fatalf("嘴应取动捕值而不是语音值：%v", row[4])
	}

	// 只有 m 才算语音，带 e 或带姿态的都是整脸动捕
	mouth, eyes := 0.5, 1.0
	if live2dVoiceMouth(live2dStatePayload{Mouth: &mouth}) == nil {
		t.Fatal("只带 m 应判为语音口型")
	}
	if live2dVoiceMouth(live2dStatePayload{Mouth: &mouth, Eyes: &eyes}) != nil {
		t.Fatal("带 e 的是整脸动捕，不能算语音")
	}
	if live2dVoiceMouth(live2dStatePayload{
		Mouth: &mouth, Pose: []float64{0.5, 0.5, 0.5},
	}) != nil {
		t.Fatal("带姿态的是整脸动捕，不能算语音")
	}
}

// 21) 戳一下：不能戳自己，目标与发起者都要有角色，600ms 频控
func TestLive2DPoke(t *testing.T) {
	env := newTestEnv(t)
	env.svc.Live2DSet("ROOM_K", live2dMember{
		SocketID: "s1", Name: "Alice", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})
	env.svc.Live2DSet("ROOM_K", live2dMember{
		SocketID: "s2", Name: "Bob", Kind: "builtin", ModelID: "hiyori", Scale: 1, AR: 1.7,
	})

	poke := func(socketID, raw string) {
		t.Helper()
		env.svc.handleLive2DPoke(&sio.Socket{ID: socketID}, l2dArgs(t, raw))
	}

	// 戳自己不广播
	poke("s1", `{"roomId":"ROOM_K","target":"s1"}`)
	if len(env.hub.rooms) != 0 {
		t.Fatalf("戳自己不该广播：%v", env.hub.rooms)
	}

	// 目标没有角色不广播，否则各端会拿查不到的 sid 去抖
	poke("s1", `{"roomId":"ROOM_K","target":"s-ghost"}`)
	if len(env.hub.rooms) != 0 {
		t.Fatalf("目标不存在时不该广播：%v", env.hub.rooms)
	}

	// 自己没有角色同样不广播
	poke("s-stranger", `{"roomId":"ROOM_K","target":"s2"}`)
	if len(env.hub.rooms) != 0 {
		t.Fatalf("没有角色的人不该能戳：%v", env.hub.rooms)
	}

	// 正常一次
	poke("s1", `{"roomId":"ROOM_K","target":"s2"}`)
	if len(env.hub.rooms) != 1 || env.hub.rooms[0] != "ROOM_K|live2d-poke" {
		t.Fatalf("应广播一条 live2d-poke，实际 %v", env.hub.rooms)
	}
	out, _ := env.hub.payloads["ROOM_K|live2d-poke"][0].(live2dPokeOut)
	if out.From != "s1" || out.Target != "s2" {
		t.Fatalf("广播内容不对：%+v", out)
	}

	// 600ms 内的第二次丢弃
	poke("s1", `{"roomId":"ROOM_K","target":"s2"}`)
	if n := len(env.hub.payloads["ROOM_K|live2d-poke"]); n != 1 {
		t.Fatalf("连点应被频控，实际广播 %d 次", n)
	}

	// 频控按人记，被戳的人能立刻戳回来
	poke("s2", `{"roomId":"ROOM_K","target":"s1"}`)
	if n := len(env.hub.payloads["ROOM_K|live2d-poke"]); n != 2 {
		t.Fatalf("被戳的人应能立刻戳回去，实际 %d 次", n)
	}
}
