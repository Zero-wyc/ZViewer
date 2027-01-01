# ZViewer

> 和朋友异地同步看番、听歌、开语音和共享屏幕的自托管房间平台。

**[English](README.en.md)** | 中文

<p align="left">
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/Zero-wyc/ZViewer?style=flat-square&logo=github&label=LICENSE&labelColor=333&color=blue" alt="MIT">
  </a>
  <img src="https://img.shields.io/github/stars/Zero-wyc/ZViewer?style=flat-square&logo=github&label=Stars&labelColor=333&color=blue" alt="Stars">
  <a href="https://github.com/Zero-wyc/ZViewer/releases">
    <img src="https://img.shields.io/github/v/release/Zero-wyc/ZViewer?style=flat-square&logo=github&label=RELEASE&labelColor=333&color=green" alt="Release">
  </a>
  <img src="https://img.shields.io/github/contributors/Zero-wyc/ZViewer?style=flat-square&logo=github&label=Contributors&labelColor=333&color=brightgreen" alt="Contributors">
  <img src="https://img.shields.io/github/repo-size/Zero-wyc/ZViewer?style=flat-square&logo=github&label=Size&labelColor=333&color=yellow" alt="Repo Size">
  <img src="https://img.shields.io/github/last-commit/Zero-wyc/ZViewer?style=flat-square&logo=github&label=Last%20Commit&labelColor=inactive" alt="Last Commit">
  <img src="https://img.shields.io/github/languages/top/Zero-wyc/ZViewer?style=flat-square&logo=typescript&labelColor=333&color=3178C6" alt="Top Language">
  <a href="https://t.me/Zero_251">
    <img src="https://img.shields.io/badge/Telegram-26A5E4?style=flat-square&logo=telegram&logoColor=white" alt="Telegram">
  </a>
</p>

[使用文档](https://docx.zviewer.zero251.xyz) · [Telegram](https://t.me/Zero_251) · [QQ 群](https://qm.qq.com/q/MuKPRVz8wc) · [高画质代理 ZViewerCLI](https://github.com/Zero-wyc/ZViewerCLI) · [手机端 ZViewerAPP](https://github.com/Zero-wyc/ZViewerAPP)

| ![](https://raw.githubusercontent.com/Zero-wyc/Image/main/All/20261003200919255.webp) | ![](https://raw.githubusercontent.com/Zero-wyc/Image/main/All/20261003200942428.webp) |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| ![](https://raw.githubusercontent.com/Zero-wyc/Image/main/All/20261003200643035.webp) | ![](https://raw.githubusercontent.com/Zero-wyc/Image/main/All/20261003200707122.webp) |
| ![](https://raw.githubusercontent.com/Zero-wyc/Image/main/All/20260930211758831.webp) | ![](https://raw.githubusercontent.com/Zero-wyc/Image/main/All/20261003201053941.webp) |
| ![](https://raw.githubusercontent.com/Zero-wyc/Image/main/All/20261003200715093.webp) | ![](https://raw.githubusercontent.com/Zero-wyc/Image/main/All/20261003201139524.webp) |

---

## Star History

<a href="https://star-history.com/#Zero-wyc/ZViewer&Zero-wyc/ZViewerCLI&Zero-wyc/ZViewerAPP&Date">

 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Zero-wyc/ZViewer,Zero-wyc/ZViewerCLI,Zero-wyc/ZViewerAPP&type=Date&theme=dark&v=2" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Zero-wyc/ZViewer,Zero-wyc/ZViewerCLI,Zero-wyc/ZViewerAPP&type=Date&v=2" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Zero-wyc/ZViewer,Zero-wyc/ZViewerCLI,Zero-wyc/ZViewerAPP&type=Date&v=2" />
 </picture>
</a>

## 功能介绍

### 1. 多人同步观影

- **同步观影**：多人同步播放，房主控制播放，观众可申请暂停 / 快进；支持多轨弹幕与字幕
- **片源**：Bilibili（支持大会员画质）、MP4 直链、WebDAV / FTP / OpenList、Emby / Jellyfin、ANI、Kazumi、TVBOX、服务器本地目录；支持 MKV / AVI / TS / WMV 与 DTS / AC3 / EAC3 音轨等
- **一起听**：网易云音乐 × 哔哩哔哩，支持哔哩哔哩PV背景和屏蔽词设置等等众多功能
- **语音**：房间语音，默认成员之间P2P连接，不支持时候使用SFU服务端中转
- **屏幕共享与推流**：WebRTC 屏幕共享（观众互助转发、按质量自动换路）与 OBS WHIP 推流（共用同一条 WebRTC 分发链路）
- **高画质代理**：使用 [ZViewerCLI](https://github.com/Zero-wyc/ZViewerCLI) 使用独立本地CLI本地获取哔站视频链接并支持高画质，极大减少服务器媒体流量
- **Windows桌面端**：采用Windows GO启动台，托管后端与网络入口，支持 IPv6 / FRP / EasyTier / Cloudflare Tunnel 外网接入
- **手机端**：Android / HarmonyOS / iOS 与平板客户端，支持一起看、一起听、投屏接收与房间语音并内嵌CLI解决手机浏览器哔哩哔哩无法高画质的问题
- **界面**：Material You风格，自定义背景与玻璃拟态，中英双语

> 浏览器建议使用 **Chrome / Edge 130+**；Safari 和 Firefox 对 MSE 与 MKV 容器支持不完整，容易出现花屏、无声或字幕异常。

### 2. 多源片库与全网搜片

房间片单不绑定单一视频源，可以把不同来源的视频放在播放列表：

- **Bilibili 与高画质代理**：自动解析 BV/AV 号、`b23.tv` 短链、番剧与直播间，支持分 P、整季选集及大会员画质 / HDR。配合 [ZViewerCLI](https://github.com/Zero-wyc/ZViewerCLI)（手机端内置）在观众本机用自己的账号 Cookie 直接拉流，不吃服务器带宽也能全房看高画质。
- **私有媒体库与存储挂载**：支持 **Emby / Jellyfin**、**WebDAV / FTP / OpenList**、**MP4 / m3u8 直链**，以及**本地文件**
- **番剧库与全网搜片**：内置 `ani-subs`、`Kazumi`、`TVBox (CMS)`、`HGhub (HPP)` 四套片源库管理；同时在后端进程内集成 Go 原生**搜片引擎**，支持 HTML/JSON/JS（goja 沙箱）规则、离屏浏览器嗅探与大模型 Agent 自动生成和修复规则

### 3. 一起听音乐

支持网易云音乐与 Bilibili ，切到「一起听」即可同步听歌：

- **双音源与共享 VIP**：房主扫码或粘贴 Cookie 登录网易云后，VIP 歌曲凭据在当前房间共享；支持网易云歌单/每日推荐/私人漫游与 B站搜索/收藏
- **播放页体验**：歌词页集成频谱可视化、翻译/罗马音歌词、音质、歌曲评论、房间聊天与弹幕等，并支持直接把 Bilibili PV 作为播放背景。

### 4. 房间语音、屏幕共享与推流

音视频互动链路全部由Piik 承载

- **房间语音**：默认使用` 3333/udp` 进行语音，udp不可用时候使用` 3337/tcp` 
- **屏幕共享（需 HTTPS）**：可共享屏幕、窗口或摄像头，默认由观众之间p2p转发，并按编码和接收质量自动降档换路；遇对称 NAT 等打洞失败情况时，默认会自动切换由服务端转发。
- **OBS 推流（需 HTTPS）**：OBS Studio 30+ 使用 WHIP 推流，信令走统一端口的 `/whip/<permit>`，媒体由内嵌 SFU 接收并转发给房间观众；在房间页面切到「OBS 推流」后按页面展示的服务器地址与 Bearer Token 填写 OBS 即可

### 5. Live2D 与界面外观

- **Live2D 角色（BETA）**：支持上传管理房间公共 Live2D 模型库，成员可在播放器画面上同屏互动；并可把角色拆出成透明置顶独立窗口，支持面捕
- **主题外观**：支持 Material You 动态取色（从壁纸自动提取色板）、玻璃拟态透明度与模糊调节、自定义背景图、明暗模式自动适配，以及中英双语切换。

---

## 多端支持

| 端 | 定位与特点 | 说明 |
| --- | --- | --- |
| **Web 网页端** | 完整体验（一起看、一起听、屏幕共享、管理后台） | 后端直接托管静态资源，单端口访问 |
| **Windows 桌面端** | Go + WebView2 启动台（`ZViewerDesktop.exe`），非 Electron | 一键启停后端与 ZViewerCLI、托盘驻留、签发本地 HTTPS 证书、按需下载组件实现 IPv6 / FRP / EasyTier / Cloudflare Tunnel 外网接入、在线检查更新与爬虫 Agent 管理 |
| **手机 / 平板端** | [ZViewerAPP](https://github.com/Zero-wyc/ZViewerAPP) | 支持 **Android 7.0+ (64位)**、**HarmonyOS 6.1+**、**iOS 16.4+（未签名 IPA 需自签侧载）**；内置 B站扫码与本地代理，手机无需另装 CLI 即可看高画质；接入系统媒体控件与后台播放；Android / HarmonyOS 支持手机端发起屏幕共享 |
| **网页控制台** | 独立小控制台 `zviewer-webgui`（默认 `3332` 端口） | 运行包与 Docker 默认自带；与主后端分离，后端未启动也能打开启停服务、查看日志或重启。不需要时可不映射 `3332` 端口 |

---

## 快速安装与部署

> 首次启动会自动创建超级管理员账号：**`root` / `root`**，登录后请第一时间修改密码。

### 方式一：安装包直接运行

从 [GitHub Releases](https://github.com/Zero-wyc/ZViewer/releases) 下载对应平台压缩包：

| 平台 | 下载包 | 启动方式 |
| --- | --- | --- |
| **Windows 桌面版（推荐）** | `zviewer-windows-x64-GUI.zip` | 解压后运行 `ZViewerDesktop.exe` |
| **Windows 单文件版** | `zviewer-windows-x64.zip` | 解压后运行 `start.bat` |
| **Linux 单文件版** | `zviewer-linux-x64.tar.gz` | 解压后执行 `./start.sh` |

启动后浏览器访问 `http://localhost:3333`（桌面版默认开启 HTTPS；控制台默认在 `3332` 端口）。

### 方式二：Docker 部署

```bash
docker run -d --name zviewer --restart unless-stopped \
  -p 3333:3333 -p 3333:3333/udp -p 3334:3334/udp -p 3337:3337 -p 3332:3332 \
  -v zviewer-data:/app/config \
  zerowyc0721/zviewer:latest
```

- **数据目录**：数据库、SSL 证书、上传文件与规则均保存在 `/app/config`；从 4.x 跨大版本升级到 5.x 建议重新部署。
- **HTTPS**：公网使用屏幕共享和语音建议配 HTTPS，可通过反代（Cloudflare / Nginx / 宝塔 / 1Panel）或内置 ACME 签发；若不用独立网页控制台，去掉 `-p 3332:3332` 即可。

---

## 端口与关键环境变量

### 端口说明

| 端口 | 协议 | 用途 |
| --- | --- | --- |
| `3333` | TCP | 网页访问、REST API、WebSocket 与 `/whip` WHIP 推流信令 |
| `3333` | UDP | 语音聊天及屏幕共享 SFU 中继媒体端口 |
| `3337` | TCP | 媒体 TCP 回退端口（UDP 被防火墙拦截时自动切换） |
| `3334` | UDP | 内置 STUN 服务，辅助语音与屏幕共享打洞（`STUN_PORT=0` 可关闭） |
| `3332` | TCP | 独立网页控制台 `zviewer-webgui`（可选） |

### 常用环境变量

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `PORT` | 主服务 HTTP/HTTPS 端口 | `3333` |
| `HOST` | 监听地址 | 双栈（`::`） |
| `CONFIG_DIR` | 数据根目录（数据库、证书、上传文件等） | `<项目根>/config` |
| `CORS_ORIGIN` | 允许的跨域来源，逗号分隔 | `*` |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | 登录鉴权密钥（公网建议显式指定） | 自动生成 |
| `SHARE_MEDIA_PORT` | 媒体 UDP 端口 | `3333` |
| `SHARE_MEDIA_TCP_PORT` | 媒体 TCP 回退端口（**不能与 `PORT` 同号**） | `3337` |
| `SHARE_MEDIA_PUBLIC_IP` | 媒体对外公网 IP 或域名（云主机/FRP/探测失败时填写） | 启动期自动探测 |
| `SHARE_SFU_MODE` | 屏幕共享路径：`off` 纯直连、`fallback` 失败转服务器中继、`only` 强制中继 | `fallback` |
| `STUN_PORT` | 内置 STUN UDP 端口（`0` 为关闭） | `3334` |
| `WEBGUI_PORT` | 网页控制台端口（`ZVIEWER_WEB_PORT` 优先级更高） | `3332` |

其余推流、Emby 客户端等配置详见 [backend-go/internal/config](backend-go/internal/config/config.go) 与 [.env.example](.env.example)。

---

## 本地开发

技术栈：**React 18 + Vite**（前端）、**Go + SQLite**（后端）、**Wails v2**（Windows 桌面UI框架）。环境需 **Go 1.26+** 与 **Node.js 22+**。

```bash
npm install && npm run db:init   # 安装依赖并初始化数据库
npm run db:upgrade               # 4.x 旧库升级
npm run db:backup                # WAL 模式下安全热备份（VACUUM INTO）
npm run dev                      # 同时启动前后端开发模式
npm run build && npm start       # 构建产物并运行
npm run lint:go && npm run test:go && npm test -w frontend
```

发布构建通过 [.github/workflows/build.yml](.github/workflows/build.yml) 触发，更多开发与构建细节可参考 [英文文档](README.en.md) 或 [文档站](https://docx.zviewer.zero251.xyz)。

---

## 文档与社区

| 资源 | 地址 |
| --- | --- |
| 完整使用与部署教程 | [docx.zviewer.zero251.xyz](https://docx.zviewer.zero251.xyz) |
| 高画质本地代理 | [ZViewerCLI](https://github.com/Zero-wyc/ZViewerCLI) |
| 手机与平板客户端 | [ZViewerAPP](https://github.com/Zero-wyc/ZViewerAPP) |
| 交流与反馈 | [Telegram](https://t.me/Zero_251) · [QQ 群](https://qm.qq.com/q/MuKPRVz8wc) · [GitHub Issues](https://github.com/Zero-wyc/ZViewer/issues) |

---

## 开源致谢

ZViewer 的实现离不开众多开源项目，在此向所有上游作者与社区致谢。完整的引用清单见 **[ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md)**，随包分发组件的许可义务见 **[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)**。

| 项目 | 许可 | 在 ZViewer 中的用途 |
| --- | --- | --- |
| [Piik](https://github.com/TNTcraftHIM/Piik) | MIT | 屏幕共享与语音的服务端共享链路（媒体面原样搬迁、转发内核移植） |
| [LiveKit](https://github.com/livekit/livekit) | Apache-2.0 | 房间语音与 SFU 媒体转发、发送端带宽估计 |
| [playsvideo](https://github.com/kzahel/playsvideo) · [mediabunny](https://github.com/Vanilagy/mediabunny) | MIT · MPL-2.0 | 浏览器端容器重封装与音频转码播放引擎、媒体解封装 |
| [JASSUB](https://github.com/ThaUnknown/jassub)（libass） | MIT（底层见声明） | 浏览器端 ASS/SSA 字幕渲染 |
| [Noto Sans SC](https://github.com/notofonts/noto-cjk) | OFL-1.1 | 内嵌字幕字体（子集） |
| [Kazumi](https://github.com/Predidit/Kazumi) · [ani-subs](https://github.com/creamycake-anime/ani-subs) · [HGhub](https://github.com/minireel/hghub) · [TVBox](https://github.com/qist/tvbox) | 各自上游 | 片源规则 / 订阅格式兼容（未内嵌源码） |
| [React](https://github.com/facebook/react) · [Vite](https://github.com/vitejs/vite) · [Go](https://github.com/golang/go) · [Pion](https://github.com/pion/webrtc) · [Video.js](https://github.com/videojs/video.js) | — | 前后端核心技术栈与 WebRTC 能力 |

同步播放与实时音视频的部分设计思路参考了 [SyncTV](https://github.com/synctv-org/synctv) 与 [MiroTalk](https://github.com/miroslavpejic85/mirotalk)，一并致谢。

