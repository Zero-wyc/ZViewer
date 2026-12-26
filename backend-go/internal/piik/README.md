# internal/piik —— Piik 服务端媒体面（原样搬迁）

本目录是 [Piik](https://github.com/TNTcraftHIM/Piik)（MIT）服务端共享链路的
**完整子树**，上游版本 `v2.9.0`（提交 `87b06f2f2d2b706ad214c1645eb4a72f425de768`，2026-12-23 同步）。
目标是把 ZViewer 屏幕共享的控制面从「照语义重写」换成「就跑 Piik 这份」。

## 收录范围

| 本目录 | 上游 |
|---|---|
| `server/protocol` | `internal/server/protocol` |
| `server/route` | `internal/server/route`（路由控制器、候选、树形策略） |
| `server/signal` | `internal/server/signal`（`/signal` WebSocket 信令） |
| `server/sfu` | `internal/server/sfu` |
| `server/room` | `internal/server/room`（房间与会话模型） |
| `server/config` | `internal/server/config` |
| `server/ordered` | `internal/server/ordered` |
| `media/forwarding` | `internal/media/forwarding`（含音频出站） |
| `media/encoded` | `internal/media/encoded` |
| `media/inputroute` | `internal/media/inputroute` |
| `tlsconfig` | `internal/tlsconfig` |
| `tests/fixtures`（在 `backend-go/tests/`） | `tests/fixtures` |

`internal/diagnostics` 与 `internal/thirdparty/livekit/sendsidebwe` 两项 ZViewer
本来就有且与上游逐字节一致，没有重复收录；import 已指到既有路径。

## 与上游的差异

### 同步脚本处理的差异（编译或路径原因）

1. import 路径：`github.com/TNTcraftHIM/Piik/internal/...` →
   `zviewer/backend/internal/piik/...`。
2. `media/forwarding/publication.go` 去掉 `AdditionalProbeDemand` 字段：
   该字段只存在于 Piik 钉的 livekit-server 伪版本，ZViewer 固定在
   `v1.13.11`。影响仅是编码器探测略保守，转发与带宽估计路径不变。
3. 删除 `media/forwarding/recovery_test.go`（依赖 `thesyncim/gopus`，
   会把 `go` 指令抬到 1.27）；测试夹具路径从 `../../../tests` 改为
   `../../../../tests`，因为子树多了一层 `piik/`。
4. 新增 `server/signal/zbridge_api.go`（母本在 `patch/zbridge_api.go.tmpl`）：
   把「房主凭证校验 / 观众 grant 校验 / 结束房间」三个动作开成方法。
   上游的 `*room.Store` 只在 `signal.Server.mu` 内安全，桥接层无法自己去碰，
   所以只能由这一侧开口；不改任何上游函数。

### ZViewer 本地补丁（同步后必须保留）

同步脚本会整目录覆盖，因此这些修复在每次同步后都要重新落位（当前已全部保留）：

- `media/forwarding/audio.go`：answer 未声明 `maxaveragebitrate` 时按 RFC 7587
  缺省值 64 kbps（`DefaultOpusReceiveLimit`）判定，避免浏览器被判成带不动共享音源。
- `media/forwarding/{encoded_source,source}.go`、`server/protocol/sfu.go`、
  `server/sfu/media.go`：增加 AV1 编码支持（自定义编码器）。
- `server/signal/server.go`：屏幕共享重连不再撞 `HOST_ALREADY_CONNECTED`。
- `server/room/store.go`：修复空房间被容量检查判成满员。
- `server/route/{api,controller,operation,opportunities}.go`、
  `server/signal/router.go`：直连收敛失败后恢复中继
  （`RelayRestoreAfterDirectFailure`），避免观众永久黑屏。
- `server/sfu/media.go`：内嵌 SFU 不再用协议上限拒绝浏览器订阅。
- `server/signal/{server,router,zbridge_api}.go`：按房间强制走 SFU
  （`forcedSfuRooms` / `SetRoomForcedSfu`），WHIP 推流房的房主是服务端虚拟会话，
  没有 P2P 端，观众必须直接分配服务器中转候选。
- `server/signal/router_pump.go`：`sfu-config` 的 `revision` 以候选真正开始时的
  revision（`operation.Current.Revision`）为准，不再使用 `prepareCandidate`
  提前估算的 `BaseRevision+1`；同一房间再次开播时两者会不一致，客户端沿用
  `sfu-config` 的 revision 回 `sfu-signal` 会被授权检查静默丢弃。
- 对应回归测试：`media/forwarding/audio_default_test.go`、
  `server/protocol/sfu_media_test.go`、`server/room/store_test.go`、
  `server/route/relay_restore_test.go`、`server/route/single_viewer_bootstrap_test.go`、
  `server/sfu/media_test.go` 等。

## 更新上游

```bash
./internal/piik/sync-from-piik.sh /path/to/Piik <commit>
```

脚本会重新拷贝、重写 import、修正夹具路径、落位上面第 4 条的新增文件，并做 gofmt。
同步后还要把「ZViewer 本地补丁」一节的文件按三方合并重新套回去，再执行
`go build ./... && go test ./internal/piik/...` 看是否还对得上。

> 上游 `main` 已进入 Piik 3.x（Rust 重写，服务端在 `crates/server`，旧的
> `internal/server/*` 子树不再存在），与本目录不兼容；本目录只能跟 2.x。
> `v2.9.0` 是 2.x 的最后一个版本。

### 同步记录

| 日期 | 上游 commit | 带进来的东西 |
|---|---|---|
| 2026-11-25 | `e79e658d` | 中继志愿容量语义（`roomCapacity`、`settings`/`physicalCapacity`）、`SourceVideoReady` 参与观众 presence 与候选判定、中继断开后的房间重建、`peerRestartAuthorized` 收紧换父重启授权、UDP 媒体套接字 2 MB 收缓冲、pacing 余量常量化、候选淘汰的 debug 原因、超载子节点优先迁走 |
| 2026-12-23 | `87b06f2f`（v2.9.0） | 2.x 最后一个版本：`media/forwarding/ice.go` 的 `NewUDPMux` 增加 `publicAddress` 参数与 hybrid UDPConn（PacketInfo）包装，新增依赖 `github.com/vnxme/hybrid v0.1.1`；`media/forwarding/transport.go` 探测计时改用 `mono.Now()`；`media/inputroute/relay.go` 移除 `maxTrackedEpochs` 上限，按分支丢失退休 epoch，发送失败时关闭 channel；相关测试同步更新 |

本次同步后仍保留上面四条脚本差异与全部 ZViewer 本地补丁（`AdditionalProbeDemand`
的形状未变，`recovery_test.go` 仍被脚本删除）。协议版本保持 `piik-v24`，
`wire-samples.json` 与 `mirror-releases.json` 均未变化，前端无需改动。

## 注意

- 桥接层（`internal/share/piikbridge`）只通过 `server/signal` 的公开面驱动本子树，
  不要反过来让本目录 import 桥接层——同步脚本会整目录覆盖，任何写在这里的
  本地逻辑都会在下次同步时丢掉。
- 上游 Piik 的 `route` / `signal` 是围绕它自己的 `room`、`config`、WebSocket
  会话设计的，接进 ZViewer 需要一层适配（房间映射、身份、事件桥），
  适配代码不要写进本目录，放在 `internal/share/piikbridge`。
