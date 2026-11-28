# 第三方组件声明

本项目以 MIT 许可发布（见 `LICENSE`），但随包分发或运行期加载的下列第三方组件
有各自的许可要求。此文件按组件列出「用途 / 许可 / 源码」三项，便于分发时合规。

## 字幕渲染（libass）

字幕默认由 libass 渲染（wasm）。整条链路的许可是**多个许可的组合**，其中
FriBiDi 是 LGPL-2.1-or-later，这是本项目唯一需要额外履行义务的部分。

| 组件 | 用途 | 许可 | 源码 |
|---|---|---|---|
| JASSUB 2.5.x | libass 的浏览器封装（JS 层） | MIT | https://github.com/ThaUnknown/jassub |
| libass | ASS/SSA 排版与渲染 | ISC | https://github.com/libass/libass |
| HarfBuzz | 字形整形（含 CJK） | MIT | https://github.com/harfbuzz/harfbuzz |
| FriBiDi | 双向文本（RTL） | **LGPL-2.1-or-later** | https://github.com/fribidi/fribidi |
| FreeType | 字体解析 | FTL 或 GPL-2.0-or-later（本项目按 FTL） | https://gitlab.freedesktop.org/freetype/freetype |

### LGPL 义务如何履行

- **独立文件分发**：上述代码编成 `jassub-worker-modern.wasm` / `jassub-worker.wasm`，
  作为独立静态资源随包发布，未静态链接进本项目代码（`frontend/src` 只通过
  JASSUB 的公开 API 调用它）。
- **可替换（relink）**：使用者可以自行用修改过的 libass/FriBiDi 重新编译 wasm，
  替换 `dist/assets/jassub-worker*.wasm` 后即可生效，无需改动本项目源码。
- **源码可得**：上表已给出上游地址；JASSUB 的构建脚本与补丁在其仓库内公开。
- **许可副本**：JASSUB 自带的 `LICENSE`（MIT）随 npm 依赖分发。

## 字幕字体（Noto Sans SC）

`frontend/public/fonts/NotoSansSC-Regular.subset.woff2` 是 Noto Sans SC Regular 的
子集（GB2312 全字集 + 标点/假名/符号），由 `frontend/scripts/build-subtitle-font.py`
生成，**不得**用 SIL OFL 之外的字体替换。

- 许可：SIL Open Font License 1.1（OFL-1.1），全文见 `frontend/public/fonts/OFL-NotoSansSC.txt`
- 源码/原始字体：https://github.com/notofonts/noto-cjk
- OFL 要求：不得单独售卖字体；修改后的字体不得使用保留字体名（Noto）。
  本项目的子集做法是「裁剪字符集」，未改动字形设计。

## 其他运行期组件

音频/视频解码、Live2D、MediaPipe 等组件的许可见各自 npm 包内的 `LICENSE`，
本项目不修改其代码，按原许可随依赖分发。
