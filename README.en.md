# ZViewer

> A self-hosted room platform for watching shows, listening to music, voice chatting and sharing screens with friends, wherever you are.

English | **[中文](README.md)**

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

[Documentation](https://docx.zviewer.zero251.xyz) · [Telegram](https://t.me/Zero_251) · [QQ Group](https://qm.qq.com/q/MuKPRVz8wc) · [High-Quality Proxy ZViewerCLI](https://github.com/Zero-wyc/ZViewerCLI) · [Mobile App ZViewerAPP](https://github.com/Zero-wyc/ZViewerAPP)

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

## Features

### 1. Watch Together

- **Synchronized viewing**: multi-user synchronized playback; the host controls playback, while viewers can request pause / seek; supports multiple danmaku and subtitle tracks
- **Video sources**: Bilibili (supports Premium membership quality), direct MP4 links, WebDAV / FTP / OpenList, Emby / Jellyfin, ANI, Kazumi, TVBOX, server local directories; supports MKV / AVI / TS / WMV and DTS / AC3 / EAC3 audio tracks, etc.
- **Listen Together**: NetEase Cloud Music × Bilibili, with Bilibili PV backgrounds, blocked-word settings and many other features
- **Voice**: in-room voice chat; P2P connections between members by default, with SFU server relay when P2P is not supported
- **Screen sharing & streaming**: WebRTC screen sharing (viewer-assisted relay, automatic quality-based stream switching) and OBS WHIP streaming over the same WebRTC distribution path
- **High-quality proxy**: use [ZViewerCLI](https://github.com/Zero-wyc/ZViewerCLI) as a standalone local CLI to fetch Bilibili video URLs locally and support high quality, greatly reducing server media traffic
- **Windows desktop**: Windows Go launcher that hosts the backend and network entry points, supporting IPv6 / FRP / EasyTier / Cloudflare Tunnel remote access
- **Mobile**: Android / HarmonyOS / iOS and tablet clients supporting watch together, listen together, cast receiving and room voice, with a built-in CLI so mobile browsers can play Bilibili at high quality
- **Interface**: Material You style, custom backgrounds and glassmorphism, Chinese and English UI

> We recommend using **Chrome / Edge 130+**. Safari and Firefox have incomplete support for MSE and MKV containers, and may show corrupted video, no audio or subtitle glitches.

### 2. Multi-Source Library and Web-Wide Search

Room playlists are not tied to a single video source — you can mix videos from different sources in the playlist:

- **Bilibili and high-quality proxy**: automatically resolves BV/AV IDs, `b23.tv` short links, anime series and live rooms; supports multi-part videos, full-season episode selection and Premium quality / HDR. Together with [ZViewerCLI](https://github.com/Zero-wyc/ZViewerCLI) (built into the mobile apps), each viewer streams directly on their own device with their own account cookie — the whole room gets high quality without using server bandwidth.
- **Private media libraries and storage mounts**: supports **Emby / Jellyfin**, **WebDAV / FTP / OpenList**, **MP4 / m3u8 direct links** and **local files**
- **Anime libraries and web-wide search**: built-in management for four source libraries — `ani-subs`, `Kazumi`, `TVBox (CMS)` and `HGhub (HPP)`; also integrates a Go-native **video search engine** inside the backend process, supporting HTML/JSON/JS (goja sandbox) rules, offscreen browser sniffing, and LLM agents that automatically generate and repair rules

### 3. Listen Together

Supports NetEase Cloud Music and Bilibili — switch to "Listen Together" to start synchronized listening:

- **Dual sources and shared VIP**: after the host logs in to NetEase Cloud by scanning a QR code or pasting a cookie, VIP song credentials are shared within the current room; supports NetEase playlists / daily recommendations / personal radio, and Bilibili search / favorites
- **Playback page experience**: the lyrics page integrates spectrum visualization, translated / romanized lyrics, audio quality, song comments, room chat and danmaku; you can also set a Bilibili PV as the playback background.

### 4. Room Voice, Screen Sharing and Streaming

All audio and video interaction paths are handled by Piik.

- **Room voice**: uses `3333/udp` by default, falling back to `3337/tcp` when UDP is unavailable
- **Screen sharing (HTTPS required)**: share a screen, window or camera; by default traffic is relayed P2P between viewers and automatically steps down / switches streams based on codec and receiving quality; when hole punching fails (e.g. symmetric NAT), it automatically switches to server relay by default.
- **OBS streaming (HTTPS required)**: OBS Studio 30+ streams via WHIP; signaling uses `/whip/<permit>` on the unified port and media is received by the embedded SFU and forwarded to room viewers. Switch the room to OBS streaming and fill in the server URL and Bearer Token shown on the page

### 5. Live2D and Appearance

- **Live2D characters (BETA)**: upload and manage a shared room Live2D model library; members can interact on the player screen; characters can be detached into a transparent, always-on-top standalone window with face tracking
- **Themes and appearance**: Material You dynamic color extraction (palette automatically extracted from the wallpaper), glassmorphism opacity and blur controls, custom background images, automatic light / dark mode, and Chinese / English switching

---

## Multi-Platform Support

| Platform | Positioning & features | Notes |
| --- | --- | --- |
| **Web** | Full experience (watch together, listen together, screen sharing, admin console) | The backend serves static assets directly, single-port access |
| **Windows desktop** | Go + WebView2 launcher (`ZViewerDesktop.exe`), not Electron | One-click start / stop of the backend and ZViewerCLI, tray residency, local HTTPS certificate issuance, on-demand component downloads for IPv6 / FRP / EasyTier / Cloudflare Tunnel remote access, online update checks and crawler Agent management |
| **Mobile / tablet** | [ZViewerAPP](https://github.com/Zero-wyc/ZViewerAPP) | Supports **Android 7.0+ (64-bit)**, **HarmonyOS 6.1+**, **iOS 16.4+ (unsigned IPA requires self-signing and sideloading)**; built-in Bilibili QR login and local proxy, so phones can play high quality without installing the CLI separately; integrates system media controls and background playback; Android / HarmonyOS support initiating screen sharing from the phone |
| **Web console** | Standalone mini console `zviewer-webgui` (default port `3332`) | Bundled by default in packages and Docker; separated from the main backend, so it can still open to start / stop services, view logs or restart even when the backend is not running. Omit the `3332` port mapping if not needed |

---

## Quick Installation and Deployment

> A super admin account is created automatically on first launch: **`root` / `root`**. Change the password as soon as you log in.

### Option 1: Run the Package Directly

Download the package for your platform from [GitHub Releases](https://github.com/Zero-wyc/ZViewer/releases):

| Platform | Package | How to start |
| --- | --- | --- |
| **Windows desktop (recommended)** | `zviewer-windows-x64-GUI.zip` | Unzip and run `ZViewerDesktop.exe` |
| **Windows single-file** | `zviewer-windows-x64.zip` | Unzip and run `start.bat` |
| **Linux single-file** | `zviewer-linux-x64.tar.gz` | Unzip and run `./start.sh` |

After startup, open `http://localhost:3333` in your browser (the desktop app enables HTTPS by default; the console is on port `3332`).

### Option 2: Docker Deployment

```bash
docker run -d --name zviewer --restart unless-stopped \
  -p 3333:3333 -p 3333:3333/udp -p 3334:3334/udp -p 3337:3337 -p 3332:3332 \
  -v zviewer-data:/app/config \
  zerowyc0721/zviewer:latest
```

- **Data directory**: the database, SSL certificates, uploaded files and rules are stored in `/app/config`; when upgrading across major versions from 4.x to 5.x, redeploying is recommended.
- **HTTPS**: for screen sharing and voice in public deployments, HTTPS is recommended — use a reverse proxy (Cloudflare / Nginx / Baota / 1Panel) or the built-in ACME issuer; if you do not need the standalone web console, just remove `-p 3332:3332`.

---

## Ports and Key Environment Variables

### Ports

| Port | Protocol | Purpose |
| --- | --- | --- |
| `3333` | TCP | Web access, REST API, WebSocket and `/whip` WHIP streaming signaling |
| `3333` | UDP | Voice chat and screen-sharing SFU relay media port |
| `3337` | TCP | Media TCP fallback port (switches automatically when UDP is blocked by a firewall) |
| `3334` | UDP | Built-in STUN service, assists voice and screen-sharing hole punching (`STUN_PORT=0` disables it) |
| `3332` | TCP | Standalone web console `zviewer-webgui` (optional) |

### Common Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `PORT` | Main service HTTP/HTTPS port | `3333` |
| `HOST` | Listen address | Dual-stack (`::`) |
| `CONFIG_DIR` | Data root directory (database, certificates, uploads, etc.) | `<project root>/config` |
| `CORS_ORIGIN` | Allowed cross-origin origins, comma-separated | `*` |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | Login authentication secrets (set explicitly in public deployments) | Auto-generated |
| `SHARE_MEDIA_PORT` | Media UDP port | `3333` |
| `SHARE_MEDIA_TCP_PORT` | Media TCP fallback port (**must differ from `PORT`**) | `3337` |
| `SHARE_MEDIA_PUBLIC_IP` | Public IP or domain for media (set for cloud hosts / FRP or when probing fails) | Auto-detected at startup |
| `SHARE_SFU_MODE` | Screen-sharing path: `off` direct only, `fallback` relay on failure, `only` force relay | `fallback` |
| `STUN_PORT` | Built-in STUN UDP port (`0` disables it) | `3334` |
| `WEBGUI_PORT` | Web console port (`ZVIEWER_WEB_PORT` takes precedence) | `3332` |

For other settings such as streaming and Emby clients, see [backend-go/internal/config](backend-go/internal/config/config.go) and [.env.example](.env.example).

---

## Local Development

Tech stack: **React 18 + Vite** (frontend), **Go + SQLite** (backend), **Wails v2** (Windows desktop UI framework). Requires **Go 1.26+** and **Node.js 22+**.

```bash
npm install && npm run db:init   # install dependencies and initialize the database
npm run db:upgrade               # migrate a 4.x database
npm run db:backup                # safe hot backup under WAL (VACUUM INTO)
npm run dev                      # start frontend and backend in dev mode together
npm run build && npm start       # build artifacts and run
npm run lint:go && npm run test:go && npm test -w frontend
```

Release builds are triggered via [.github/workflows/build.yml](.github/workflows/build.yml); for more development and build details, see the [Chinese README](README.md) or the [documentation site](https://docx.zviewer.zero251.xyz).

---

## Documentation and Community

| Resource | Link |
| --- | --- |
| Full usage and deployment guide | [docx.zviewer.zero251.xyz](https://docx.zviewer.zero251.xyz) |
| High-quality local proxy | [ZViewerCLI](https://github.com/Zero-wyc/ZViewerCLI) |
| Mobile and tablet clients | [ZViewerAPP](https://github.com/Zero-wyc/ZViewerAPP) |
| Discussion and feedback | [Telegram](https://t.me/Zero_251) · [QQ Group](https://qm.qq.com/q/MuKPRVz8wc) · [GitHub Issues](https://github.com/Zero-wyc/ZViewer/issues) |

---

## Open Source Acknowledgements

ZViewer would not exist without the open source community. Many thanks to all upstream authors and maintainers. See **[ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md)** (Chinese) for the full list of referenced projects, and **[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)** for license obligations of bundled components.

Key upstream projects include [Piik](https://github.com/TNTcraftHIM/Piik) (MIT, server-side screen-sharing/voice media pipeline), [LiveKit](https://github.com/livekit/livekit) (Apache-2.0, voice and SFU media forwarding), [playsvideo](https://github.com/kzahel/playsvideo) (MIT) and [mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0) for in-browser transcoding and demuxing, [JASSUB](https://github.com/ThaUnknown/jassub) / libass for subtitle rendering, [Noto Sans SC](https://github.com/notofonts/noto-cjk) (OFL-1.1) for the bundled subtitle font, and the [Kazumi](https://github.com/Predidit/Kazumi) / [ani-subs](https://github.com/creamycake-anime/ani-subs) / [HGhub](https://github.com/minireel/hghub) / [TVBox](https://github.com/qist/tvbox) source ecosystems for format compatibility. Playback-sync and real-time media designs also drew inspiration from [SyncTV](https://github.com/synctv-org/synctv) and [MiroTalk](https://github.com/miroslavpejic85/mirotalk).
