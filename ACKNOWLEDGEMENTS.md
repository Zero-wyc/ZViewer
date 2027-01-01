# 开源致谢与引用项目

ZViewer 以 MIT 许可发布，项目的实现离不开众多开源项目。本文件列出 ZViewer 直接引用、移植、兼容或借鉴的开源项目，向所有作者与社区致谢。

- 随包分发组件的**许可义务与合规说明**（含 libass / FriBiDi / Noto Sans SC 等）见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
- 依赖的完整版本清单见 [frontend/package.json](frontend/package.json)、[package-lock.json](package-lock.json) 与 [backend-go/go.mod](backend-go/go.mod)、`backend-go/go.sum`。

## 一、直接沿用或移植的上游代码

以下项目有源码或构建产物直接进入本仓库，是本项目最重要的上游：

| 项目 | 上游 | 许可 | 在 ZViewer 中的用途 |
| --- | --- | --- | --- |
| **Piik** | [TNTcraftHIM/Piik](https://github.com/TNTcraftHIM/Piik) | MIT | 屏幕共享与语音的服务端共享链路：`backend-go/internal/piik` 为上游 `v2.9.0` 服务端媒体面的原样搬迁，`backend-go/internal/share/{forwarding,encoded,inputroute}` 与 `internal/diagnostics` 等为从 Piik 移植的转发内核；上游 `LICENSE` 已保留在 `backend-go/internal/piik/LICENSE`，本地补丁与差异见各目录 README。 |
| **LiveKit** | [livekit/livekit](https://github.com/livekit/livekit) | Apache-2.0 | 房间语音与 SFU 媒体转发：使用 `livekit-server`、`livekit/protocol`、`mediatransportutil` 等 Go 组件，`internal/thirdparty/livekit/sendsidebwe` 来自 LiveKit 的发送端带宽估计，`livekit-server` 可执行文件随包分发；`LICENSE` / `NOTICE` 保留在 `backend-go/internal/thirdparty/livekit/`。 |
| **playsvideo** | [kzahel/playsvideo](https://github.com/kzahel/playsvideo) | MIT | 浏览器端容器重封装与音频转码播放引擎（`frontend/vendor/playsvideo`，vendored fork，含 ZViewer 本地补丁；所附 `ffmpeg-core` 用于音频转码），详见 [docs/mediabunny-fork.md](docs/mediabunny-fork.md)。 |
| **mediabunny** | [Vanilagy/mediabunny](https://github.com/Vanilagy/mediabunny) | MPL-2.0 | 容器解封装与媒体读写基础库（`frontend/vendor/mediabunny`，vendored 副本）。 |
| **JASSUB** | [ThaUnknown/jassub](https://github.com/ThaUnknown/jassub) | MIT | 浏览器端 libass 字幕渲染封装（wasm 版 libass / HarfBuzz / FriBiDi / FreeType 链路），底层组件许可详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。 |
| **Noto Sans SC** | [notofonts/noto-cjk](https://github.com/notofonts/noto-cjk) | SIL OFL-1.1 | 内嵌字幕字体 `NotoSansSC-Regular.subset.woff2`（字符子集），详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。 |

## 二、片源生态与协议兼容

以下项目以**协议 / 规则格式兼容**的方式接入，未内嵌其源码（内置规则源、订阅地址与解析规则由对应社区维护）：

| 项目 | 上游 | 说明 |
| --- | --- | --- |
| **Kazumi / KazumiRules** | [Predidit/Kazumi](https://github.com/Predidit/Kazumi) · [Predidit/KazumiRules](https://github.com/Predidit/KazumiRules) | 兼容 Kazumi 规则格式与规则订阅，内置规则推荐取自 KazumiRules 索引。 |
| **ani-subs** | [creamycake-anime/ani-subs](https://github.com/creamycake-anime/ani-subs) | 兼容 ani-subs 订阅源与解析接口。 |
| **HGhub (HPP)** | [minireel/hghub](https://github.com/minireel/hghub) | 兼容 HGhub HPP 插件源与宿主接口。 |
| **TVBox** | [qist/tvbox](https://github.com/qist/tvbox) | 兼容 TVBox 配置接口（`sites` / `parses` / `lives` 等）与 CMS 采集源格式。 |
| **OpenList / AList** | [OpenListTeam/OpenList](https://github.com/OpenListTeam/OpenList) · [alist-org/alist](https://github.com/alist-org/alist) | 兼容 OpenList / AList 的挂载与加密约定。 |

## 三、核心技术与运行依赖

### 前端（`frontend/`）

| 项目 | 用途 |
| --- | --- |
| [React](https://github.com/facebook/react) · [React Router](https://github.com/remix-run/react-router) | UI 框架与路由 |
| [Vite](https://github.com/vitejs/vite) · [TypeScript](https://github.com/microsoft/TypeScript) · [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss) | 构建工具、类型系统与样式方案 |
| [i18next](https://github.com/i18next/i18next) · react-i18next | 中英双语国际化 |
| [Zustand](https://github.com/pmndrs/zustand) | 状态管理 |
| [Socket.IO](https://github.com/socketio/socket.io) Client | 房间实时通信 |
| [Video.js](https://github.com/videojs/video.js)（`@videojs/core` / `@videojs/dash-video`） | 主播放器引擎（DASH） |
| [ArtPlayer](https://github.com/zhw2590582/ArtPlayer) | 辅助播放器与组件参考 |
| [danmaku](https://github.com/weizhenye/Danmaku) | 弹幕渲染 |
| [hls.js](https://github.com/video-dev/hls.js) · [flv.js](https://github.com/bilibili/flv.js) | HLS / FLV 播放与直播 |
| [PixiJS](https://github.com/pixijs/pixijs) · untitled-pixi-live2d-engine | Live2D 角色渲染 |
| [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe)（`@mediapipe/tasks-vision`） | Live2D 面部捕捉 |
| [Material Color Utilities](https://github.com/material-foundation/material-color-utilities) | Material You 动态取色 |
| [Lucide](https://github.com/lucide-icons/lucide) · clsx · tailwind-merge | 图标与样式工具 |

开发与测试工具：ESLint、Prettier、[Playwright](https://github.com/microsoft/playwright)（Playwright Test）。

### 后端（`backend-go/`）

| 项目 | 用途 |
| --- | --- |
| [Go](https://github.com/golang/go) · [modernc.org/sqlite](https://gitlab.com/cznic/sqlite) | 服务端语言与纯 Go SQLite 驱动 |
| [Pion](https://github.com/pion/webrtc)（`webrtc` / `ice` / `stun` / `rtp` / `rtcp` / `srtp` / `sctp` 等） | WebRTC 推拉流、语音与屏幕共享的 Go 实现 |
| [coder/websocket](https://github.com/coder/websocket) | WebSocket 通信 |
| [goja](https://github.com/dop251/goja) · [goja_nodejs](https://github.com/dop251/goja_nodejs) · [esbuild](https://github.com/evanw/esbuild) | 搜片规则 JS 沙箱与 HPP 插件转译 |
| [goquery](https://github.com/PuerkitoBio/goquery) · [cascadia](https://github.com/andybalholm/cascadia) · [htmlquery](https://github.com/antchfx/htmlquery) · [xpath](https://github.com/antchfx/xpath) | HTML / XML 解析与规则匹配 |
| [regexp2](https://github.com/dlclark/regexp2) | 兼容 PCRE 的正则（规则引擎） |
| [golang-jwt](https://github.com/golang-jwt/jwt) | 登录鉴权令牌 |
| [go-qrcode](https://github.com/skip2/go-qrcode) | 登录 / 分享二维码 |
| [dhowden/tag](https://github.com/dhowden/tag) | 音频元数据解析 |
| [zap](https://github.com/uber-go/zap) · [protobuf](https://github.com/protocolbuffers/protobuf-go) | 日志与序列化 |
| [golang.org/x](https://github.com/golang/crypto)（crypto / image / net / sys / text） | Go 官方扩展库 |

### 桌面端与可选网络组件（`desktop/`）

| 项目 | 用途 |
| --- | --- |
| [Wails v2](https://github.com/wailsapp/wails) · Microsoft Edge WebView2 | Windows 桌面启动台（`ZViewerDesktop.exe`） |
| [EasyTier](https://github.com/EasyTier/EasyTier) | 可选组网 / 外网接入组件 |
| [FRP](https://github.com/fatedier/frp) | 可选内网穿透组件（许可文本见 `desktop/assets/LICENSE-FRP.txt`） |
| [Cloudflare cloudflared](https://github.com/cloudflare/cloudflared) | 可选 Cloudflare Tunnel 组件 |

> 上述网络组件由桌面端按需下载或随包分发，各自许可以组件内 `LICENSE` 为准。

## 四、思路与设计参考

以下项目未包含代码，但在同步播放或实时音视频的工程实现上为本项目提供了重要参考：

| 项目 | 上游 | 参考内容 |
| --- | --- | --- |
| **SyncTV** | [synctv-org/synctv](https://github.com/synctv-org/synctv) | 同步播放的延迟补偿、客户端自检校准与播放状态解耦思路 |
| **MiroTalk** | [miroslavpejic85/mirotalk](https://github.com/miroslavpejic85/mirotalk) | 屏幕共享 ICE 候选队列、采集约束与码率控制等工程实践 |

## 许可说明

- 本项目代码以 MIT 许可发布，见 [LICENSE](LICENSE)。
- 各第三方依赖均按其原许可分发，完整许可文本保留在对应 npm 包、Go 模块缓存或仓库 License 文件中。
- 如发现本清单有遗漏、错标或上游信息变更，欢迎提交 Issue 或 PR 指正。
