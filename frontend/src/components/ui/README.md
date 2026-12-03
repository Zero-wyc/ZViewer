# ZViewer 前端设计语言

> 目标：同一件事只有一种写法。按钮、开关、标签、弹窗都从 `frontend/src/components/ui` 取，
> 页面里不再手写 `flex h-8 w-8 items-center justify-center` 这类控件骨架。
> 巡检：`node scripts/check-ui-consistency.mjs`（CI 用 `--fail`）。
> 对照页：`npm run dev` 后打开 `/ui-gallery.html`，深浅两色与各档位一次铺开，改控件后先在这里过一眼。

## 1. 三条原则

1. **控件即语义**：先问「这是主操作、次操作、还是工具按钮」，再选组件与档位；不按像素临时调。
2. **刻度优先**：尺寸、圆角、颜色只从本文的刻度取。刻度不够时加刻度，不加临时类名。
3. **反馈克制**：文字按钮有高光与涟漪；工具图标按钮只做透明度 + 按下缩放，避免面板里堆阴影。

## 2. 颜色角色

全部走主题变量（`--md-sys-color-*`，随 zen 主题与深浅色切换），禁止硬编码十六进制色值（媒体浮层除外，见 §4）。

| 角色 | 变量 | 用途 |
| --- | --- | --- |
| 主操作 | `primary` / `on-primary` | 一屏一个的主按钮、选中态 |
| 主容器 | `primary-container` / `on-primary-container` | 选中的 tab、开关开启、状态块 |
| 次容器 | `secondary-container` | 次按钮、成功态标签 |
| 表面 | `surface` / `surface-container` / `-high` / `-highest` | 卡片底、悬停底、分区 |
| 文字 | `on-surface` / `on-surface-variant` | 主文字 / 次要文字与图标 |
| 危险 | `error` / `on-error` / `error-container` | 删除、断开、失败 |
| 玻璃 | `--glass-bg` + `.glass-card` | 悬浮面板、顶栏芯片 |

## 3. 尺寸刻度

### 表单控件高度（`CONTROL_HEIGHT`）

| 档位 | 高度 | 场景 |
| --- | --- | --- |
| `sm` | 32px | 表格行内、工具条 |
| `md` | 40px | 默认 |
| `lg` | 48px | 表单主操作、登录页 |

### 图标按钮（`ICON_BUTTON_SIZE`）

盒 / 字形（字形由 `.zen-icon-btn` 注入的 `--zen-icon-glyph` 决定，调用方不写图标尺寸）：

| 档位 | 盒 | 字形 | 场景 |
| --- | --- | --- | --- |
| `xs` | 20 | 14 | 行内极小（标签删除） |
| `sm` | 24 | 16 | 列表行尾、面板小按钮 |
| `md` | 28 | 16 | 默认：弹窗关闭、卡片工具 |
| `lg` | 32 | 20 | 播放器工具栏 |
| `xl` | 40 | 20 | 工具条主按钮 |
| `2xl` | 48 | 24 | 悬浮入口（与 Button lg 同高） |
| `fluid` | 2.5vh（≥20） | 同盒 | 播放页侧边工具条 |
| `fluid-sm` | 3.6vh（≥28） | 同盒 | 卡片歌手行 |
| `fluid-lg` | 5vh（≥36） | 同盒 | 卡片主控制三键 |

`fluid*` 是播放页专用：播放器要按视口高度等比缩放，这是唯一允许的「非像素刻度」。

个别场景需要「点击区大、图标小」（如顶栏语言按钮 32px 盒配 16px 图标），用 `glyph="16px"` 覆盖字形，不要改 size 或另写图标类。

### 圆角与焦点

- 控件圆角：`--md-sys-shape-corner`（`RADIUS.control`）；嵌在外层控件里的小块用 `RADIUS.inner`（-2px）。
- 胶囊：`rounded-full` 仅用于纯图标圆钮与 Chip。
- 焦点环：`FOCUS_RING`（`focus-visible` + 2px 主色 + 2px 偏移）。禁用态：`DISABLED`（50% 透明 + 禁点）。

## 4. 组件分工

| 组件 | 用途 | 不该用它做 |
| --- | --- | --- |
| `Button` | 带文字的按钮：`primary` / `secondary` / `ghost` / `danger`，`sm/md/lg` | 只有图标的按钮 |
| `IconButton` | 只有图标的按钮：`plain` / `ghost` / `tonal` / `outline` / `glass` / `danger`，`tone` 控制图标色，`badge` 带角标 | 有文字的按钮 |
| `Chip` | 短文案的可点小按钮（审批、过滤词）；`media` / `mediaOutline` 专供深色媒体浮层 | 只读徽章（用 `Tag`） |
| `Tag` | 只读徽章：状态、分类 | 可点操作 |
| `Tabs` | 一组互斥选项，**会切换下方内容**：`pill`（页面级，占满整行并居中）/ `segmented`（工具条视图切换，32px 与 `Button sm` 同高） | 只是取值的开关 |
| `SegmentedToggle` | 设置项取值（不切换内容），带滑块指示器 | 页面级导航 |
| `Switch` | 布尔开关；`tone="inverse"` 用于深色媒体面板。关闭态轨道描边 + 灰色旋钮，开启态主色轨道 + `on-primary` 旋钮 | 两个选项的互斥选择（用 Tabs） |
| `Modal` / `ModalShell` | 标准弹窗（标题+内容+footer）/ 自定义外框 | 页面跳转 |
| `Card` | 玻璃卡片容器 | 面板内的次级分区（用 `surface-container` 底） |

`IconButton.label` 必填，落到 `aria-label`；`Chip` / `Tabs` 的纯图标项用 `label` / `ariaLabel` 补齐无障碍名。

## 5. 正例 / 反例

```tsx
// ✅ 工具按钮：尺寸、反馈、无障碍名都由组件决定
<IconButton size="lg" onClick={onNext} icon={<SkipNext />} label={t('下一首')} />

// ❌ 手写骨架：尺寸各写一套，鼠标按下没有统一反馈，容易漏 aria-label
<button className="flex h-8 w-8 items-center justify-center transition-opacity active:scale-90">
  <SkipNext className="h-5 w-5" />
</button>
```

```tsx
// ✅ 页面级互斥选项
<Tabs ariaLabel={t('管理页标签')} value={tab} onChange={setTab}
  items={[{ value: 'users', label: t('用户管理'), icon: <Users className="h-4 w-4" /> }]} />

// ❌ 每个 tab 一段 style 三元表达式
<button style={{ backgroundColor: active ? 'var(--md-sys-color-primary-container)' : 'var(--glass-bg)' }}>…
```

```tsx
// ✅ 开关：深浅面板各一档，不再手写轨道与圆钮
<Switch checked={on} onChange={(e) => setOn(e.target.checked)} aria-label={t('歌词模糊')} />
<Switch tone="inverse" checked={on} onChange={(e) => setOn(e.target.checked)} aria-label={t('毛玻璃封面背景')} />
```

### 状态色（真机复核补充）

| 状态 | 轨道 | 旋钮 | 说明 |
| --- | --- | --- | --- |
| 开 · default | `primary` | `on-primary` | 深色主题下 `on-primary` 才是深色，用 `surface` 会与轨道糊在一起 |
| 关 · default | `surface-container-highest` + `outline` 描边 | `outline` | 只靠 `outline-variant` 时轨道沉进背景，像一颗悬空圆点 |
| 开 · inverse | 白 | 黑 | 深色媒体面板专用 |
| 关 · inverse | `white/20` + `white/45` 描边 | 白 | 无描边时轨道在深底上不可见 |

描边用 `border` 而不是 `ring`：轨道带内联 `box-shadow`（开态光晕 / 关态内阴影），
`ring` 同样走 `box-shadow`，会被内联样式整个覆盖。

## 6. 全局样式类

`index.css` 里的 `.glass-card`、`.zen-card`、`.zen-btn`、`.zen-scroll`、`.hide-scrollbar`、动画类（`zen-*-enter`）属于**样式基建**，可以继续用。

新代码不要再新增 `.bili-liquid-btn` 这类「某个页面的按钮样式」：需要新外观就在 `tokens.ts` 加一档 variant，让所有页面共用。

## 7. 现状与后续

已统一（本轮，图标按钮 389→332、`IconButton` 67 处、手写开关 5→0）：播放页侧边工具条整条（`PlayerSongControl`，17 个按钮）、移动端工具栏（`PlayerMobileToolbarRow`）、播放卡三键与歌手行（`PlayerCardFace`）、房间悬浮入口与收起（`RoomInfoFab`、`TrafficPanel`）、弹窗关闭/全屏（`Modal`、`FullscreenOverlay`、`CommentListSheet`）、顶栏语言（`Header`）、管理页页面级 tab 与列表/平铺分段（`AdminPage`）、审批浮层胶囊（`MusicAppShell`、`PlayerNoticeOverlay`）、推送面板与播放设置开关（`MoviePushPanel`、`PlayerSettingsModal`）。

真机复核（2026-12-04）：在 `1366×900` / `390×844`、深浅两色下逐屏看过登录、首页、管理页（用户/房间/设置）、房间与播放卡，修了三处——开关关闭态在深浅两色下都不可辨（改为描边轨道 + `outline` 旋钮）、`segmented` 外框比并排按钮高 6px（固定 32px）、`pill` 选中态只靠填充与灰描边区分（描边同步主色）。随后补正：`pill` 改成 `inline-flex` 后失去整行宽度，管理页标签从居中变贴左，现改为 `flex w-full justify-center`，与改造前的按钮组一致。

待跟进（巡检脚本会持续列出）：`MusicBilibiliPage`、`MusicTopNav`、`MusicWidgetBar`、`MusicQueuePopup`、`RoomInfoPanel`、`Live2D*` 里仍有手写图标按钮。迁移方式就是上面的正例：换成 `IconButton`，尺寸从刻度选，删掉图标上的 `h-4 w-4`。
