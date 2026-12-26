package easytier

import (
	"testing"
	"time"
)

func validHint() Hint {
	return Hint{
		Ready:         true,
		NetworkName:   "zviewer-test",
		NetworkSecret: "secret-123456",
		Peers:         []string{"tcp://192.168.1.10:11010", "tcp://192.168.1.10:11010"},
		HostVirtualIP: "10.126.126.1",
		HostPort:      3333,
		Scheme:        "https",
	}
}

func TestStoreUpdateSnapshotAndClear(t *testing.T) {
	store := NewStore()
	if _, ok := store.Snapshot(); ok {
		t.Fatal("初始状态不应就绪")
	}
	if err := store.Update(validHint()); err != nil {
		t.Fatalf("上报失败: %v", err)
	}
	got, ok := store.Snapshot()
	if !ok || !got.Ready {
		t.Fatalf("Snapshot=%+v ok=%v，期望就绪", got, ok)
	}
	if got.AccessURL != "https://10.126.126.1:3333/" {
		t.Fatalf("AccessURL=%q，期望自动补全", got.AccessURL)
	}
	if got.UpdatedAt == 0 {
		t.Fatal("UpdatedAt 应由服务端生成")
	}
	if len(got.Peers) != 2 {
		t.Fatalf("Peers=%v，期望保留两条", got.Peers)
	}
	// 返回的副本不应与原存储共享切片
	got.Peers[0] = "tampered"
	again, _ := store.Snapshot()
	if again.Peers[0] != "tcp://192.168.1.10:11010" {
		t.Fatal("快照应返回 Peers 副本")
	}

	if err := store.Update(Hint{Ready: false}); err != nil {
		t.Fatalf("清空失败: %v", err)
	}
	if _, ok := store.Snapshot(); ok {
		t.Fatal("ready=false 后应清空")
	}
}

func TestStoreRejectsIncompleteHint(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*Hint)
	}{
		{"缺网络名", func(h *Hint) { h.NetworkName = " " }},
		{"缺密钥", func(h *Hint) { h.NetworkSecret = "" }},
		{"虚拟 IP 无效", func(h *Hint) { h.HostVirtualIP = "not-an-ip" }},
		{"不支持 IPv6", func(h *Hint) { h.HostVirtualIP = "fd00::1" }},
		{"端口越界", func(h *Hint) { h.HostPort = 0 }},
		{"协议无效", func(h *Hint) { h.Scheme = "ftp" }},
		{"对端过多", func(h *Hint) { h.Peers = []string{"a", "b", "c", "d", "e", "f", "g", "h", "i"} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := NewStore()
			hint := validHint()
			tc.mutate(&hint)
			if err := store.Update(hint); err == nil {
				t.Fatal("期望校验失败")
			}
			if _, ok := store.Snapshot(); ok {
				t.Fatal("校验失败不应写入")
			}
		})
	}
}

func TestStoreExpiresStaleHint(t *testing.T) {
	now := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)
	store := NewStoreWithTTL(90 * time.Second)
	store.now = func() time.Time { return now }
	if err := store.Update(validHint()); err != nil {
		t.Fatal(err)
	}
	now = now.Add(80 * time.Second)
	if _, ok := store.Snapshot(); !ok {
		t.Fatal("TTL 内应保持就绪")
	}
	now = now.Add(11 * time.Second)
	if _, ok := store.Snapshot(); ok {
		t.Fatal("超过 TTL 应失效")
	}
	now = now.Add(time.Second)
	if _, ok := store.Snapshot(); ok {
		t.Fatal("过期后应清空，直到下次心跳重新上报")
	}
}

func TestStoreNilReceiver(t *testing.T) {
	var store *Store
	if _, ok := store.Snapshot(); ok {
		t.Fatal("nil store 应未就绪")
	}
	if err := store.Update(validHint()); err != nil {
		t.Fatalf("nil store Update 不应报错: %v", err)
	}
}
