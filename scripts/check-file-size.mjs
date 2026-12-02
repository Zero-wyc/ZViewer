#!/usr/bin/env node
/**
 * 源码体积守门：找出「单文件过大」的源码，防止巨型文件继续变大。
 *
 * 背景：`i18n/locales/*.ts`、`desktop/ui/styles.css` 这类由脚本生成或纯样式
 * 聚合的文件天然很大，拆它没有收益（还要改生成器），因此按「生成物/样式」
 * 单独列出，不计入阈值。真正要盯的是手写逻辑文件：一个 2000 行的组件同时
 * 承担取数、状态机、渲染，评审和定位成本会随行数超线性上升。
 *
 * 用法：
 *   node scripts/check-file-size.mjs            # 只报告，不失败（本地巡检）
 *   node scripts/check-file-size.mjs --fail     # 超过 max 的未登记文件返回 1（CI 用）
 *   node scripts/check-file-size.mjs --json     # 输出 JSON，便于其他脚本消费
 *
 * 阈值口径：统计物理行数（含注释与空行）。新文件默认不许超过 `--max`
 * （默认 1200）；已存在的历史大文件登记在 ALLOWED 里，写清为什么暂时保留、
 * 打算怎么拆，避免「不知道能不能动」。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, extname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const maxLines = Number(
  (process.argv.find((arg) => arg.startsWith("--max=")) ?? "").split("=")[1] ||
    1200,
);
const shouldFail = args.has("--fail");
const asJson = args.has("--json");

/** 扫描范围：只统计手写源码，跳过依赖与构建产物。 */
const ROOTS = ["frontend/src", "backend-go", "desktop"];

/**
 * 外源组件：整目录从别的项目引入，本仓库只做引用与最小适配。
 * 拆它没有意义（同步上游就冲突），所以既不统计也不进白名单。
 */
const EXTERNAL = ["backend-go/internal/piik"];
const EXTENSIONS = new Set([".ts", ".tsx", ".go", ".css"]);
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "vendor",
  "locales", // i18n 词条由 scripts/i18n-extract.mjs 生成
  "__tests__",
  "testdata",
]);

/**
 * 历史大文件白名单：path → 原因 + 拆分方向。
 * 新增条目必须有「为什么现在不拆」和「下一步怎么拆」，否则不如直接拆。
 */
const ALLOWED = new Map([
  [
    "frontend/src/modules/music/hooks/useListenTogether.ts",
    "一起听：socket 协议 + 队列 + 播放器状态机耦合，待按 连接/队列/播放 三段拆",
  ],
  [
    "frontend/src/modules/music/pages/MusicBilibiliPage.tsx",
    "B 站音乐页：搜索/推荐/榜单三套列表逻辑内联，待抽 useBiliFeed",
  ],
  [
    "frontend/src/modules/room/components/MoviePushPanel.tsx",
    "推送面板：数据源目录已拆到 moviePushSources.ts，剩余为十余种源的表单与解析流程，待按源类型拆子组件",
  ],
  [
    "frontend/src/modules/room/watch-together/useWatchTogether.ts",
    "一起看同步器：与 WatchTogetherCore 共用状态机，需成对重构",
  ],
  [
    "frontend/src/modules/room/watch-together/WatchTogetherCore.tsx",
    "一起看播放舞台：与 useWatchTogether 成对重构",
  ],
  [
    "frontend/src/modules/live2d/components/RoomLive2DHost.tsx",
    "Live2D 舞台宿主：渲染循环与 UI 交织，需先抽渲染 hook",
  ],
  [
    "frontend/src/modules/music/pages/MusicMyPage.tsx",
    "我的音乐：歌单/收藏/历史三 tab 同一组件",
  ],
  [
    "frontend/src/modules/music/pages/MusicCloudPage.tsx",
    "云盘音乐：上传/浏览/播放内联",
  ],
  [
    "frontend/src/pages/ProfilePage.tsx",
    "个人中心：资料/安全/设备三块表单内联",
  ],
  [
    "frontend/src/modules/piik-share/endpoint.ts",
    "P2P 端侧状态机：与 session.ts 强耦合，拆分需同步改协议层",
  ],
  [
    "frontend/src/hooks/useSubtitles.ts",
    "字幕加载与样式应用：依赖 mkv-embedded 的解析结果",
  ],
  [
    "frontend/src/modules/music/components/MusicTopNav.tsx",
    "音乐顶栏：导航 + 搜索 + 播放控制内联",
  ],
  [
    "frontend/src/modules/music/components/PlayerLyricPanel.tsx",
    "歌词面板：逐字动画与滚动锚点逻辑集中",
  ],
  [
    "frontend/src/modules/music/components/ListenTogetherPanel.tsx",
    "一起听面板：与 useListenTogether 成对重构",
  ],
  [
    "frontend/src/modules/room/components/MovieListPanel.tsx",
    "影片列表面板：列表/排序/右键菜单内联",
  ],
  [
    "frontend/src/modules/room/components/RoomInfoPanel.tsx",
    "房间信息面板：成员/设置/邀请三块共用一份状态",
  ],
  [
    "frontend/src/pages/admin/SettingsTab.tsx",
    "系统设置：多组独立表单，待按分组拆",
  ],
  [
    "frontend/src/pages/admin/CrawlerTab.tsx",
    "全网搜片页：子组件已拆到 crawler/，剩余为取数、导入与批量操作状态，待抽 useCrawlerAdmin",
  ],
  [
    "frontend/src/modules/music/pages/MusicFmPage.tsx",
    "私人 FM：推荐流与播放器状态耦合",
  ],
  [
    "backend-go/internal/api/admin.go",
    "管理端接口：房间/用户/统计多组 handler 共用鉴权，待按资源拆文件",
  ],
  [
    "frontend/src/modules/emby/EmbyBrowser.tsx",
    "Emby 浏览器：目录树与播放解析耦合",
  ],
  [
    "frontend/src/components/VideoPlayer/SettingsPanel.tsx",
    "播放器设置面板：多组开关共用一份状态",
  ],
  [
    "frontend/src/modules/live2d/core/live2d-renderer.ts",
    "Live2D 渲染器：WebGL 管线集中，可按 初始化/绘制/交互 拆",
  ],
  [
    "desktop/controller/controller.go",
    "桌面壳控制器：托盘/窗口/更新/房间入口集中",
  ],
  ["backend-go/internal/ftp/ftp.go", "FTP 客户端：协议命令与目录解析集中"],
  [
    "backend-go/internal/api/emby.go",
    "Emby/Jellyfin 反代与浏览：两套协议共用一份 DTO",
  ],
  [
    "backend-go/internal/crawler/agent.go",
    "采集代理：规则执行与 LLM 工具循环内联",
  ],
  ["backend-go/internal/crawler/tools.go", "采集工具集：工具描述与实现同文件"],
  [
    "backend-go/internal/thirdparty/livekit/sendsidebwe/congestion_detector.go",
    "第三方拥塞检测器（上游代码）",
  ],
  ["desktop/ui/styles.css", "桌面控制台样式：纯 CSS 聚合，拆分只影响构建产物"],
  ["frontend/src/index.css", "全局样式与设计令牌：纯 CSS 聚合，按层拆分收益低"],
]);

async function walk(dir, out) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (EXTERNAL.some((prefix) => join(dir, entry.name).endsWith(prefix)))
        continue;
      await walk(join(dir, entry.name), out);
      continue;
    }
    if (!EXTENSIONS.has(extname(entry.name))) continue;
    // 测试文件天然可以很长（用例堆叠），不参与体积守门。
    if (
      /\.(test|spec)\.(ts|tsx)$/.test(entry.name) ||
      entry.name.endsWith("_test.go")
    )
      continue;
    const full = join(dir, entry.name);
    const info = await stat(full);
    if (!info.isFile()) continue;
    const text = await readFile(full, "utf8");
    const lines = text.length === 0 ? 0 : text.split("\n").length;
    out.push({ path: relative(root, full), lines, bytes: info.size });
  }
}

const files = [];
for (const dir of ROOTS) await walk(join(root, dir), files);
files.sort((a, b) => b.lines - a.lines);

const rows = files
  .filter((file) => file.lines >= 800)
  .map((file) => {
    const reason = ALLOWED.get(file.path);
    const status = reason ? "allow" : file.lines > maxLines ? "fail" : "warn";
    return { ...file, status, reason };
  });

const failing = rows.filter((row) => row.status === "fail");

// 白名单自身也会过期：文件被拆到 800 行以下或已删除时，条目应同步移除
const stale = [...ALLOWED.keys()]
  .filter((path) => !rows.some((row) => row.path === path))
  .sort();

if (asJson) {
  console.log(
    JSON.stringify({ maxLines, rows, failing: failing.length, stale }, null, 2),
  );
} else {
  const mark = { fail: "✗", warn: "!", allow: "·" };
  console.log(`源码行数检查（阈值 ${maxLines} 行，≥800 行列出）\n`);
  for (const row of rows) {
    const tail = row.reason ? `  — ${row.reason}` : "";
    console.log(
      `${mark[row.status]} ${String(row.lines).padStart(6)}  ${row.path}${tail}`,
    );
  }
  console.log(
    `\n共 ${rows.length} 个文件 ≥800 行；未登记且超阈值 ${failing.length} 个。`,
  );
  if (failing.length > 0) {
    console.log(
      "处理方式：拆分成同目录子模块，或在 ALLOWED 中登记原因与拆分方向。",
    );
  }
  if (stale.length > 0) {
    console.log(
      `\n白名单里 ${stale.length} 条已过期（文件已删除或已降到 800 行以下），可删：`,
    );
    for (const path of stale) console.log(`  ${path}`);
  }
}

if (shouldFail && failing.length > 0) process.exit(1);
