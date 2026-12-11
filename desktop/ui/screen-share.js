(() => {
  'use strict';
  // 一次最多带 256 个进程：这是线格式的安全上限，不是用户能感觉到的配额。
  // 选择上限按「程序」算（页面上是 8 个），一个程序展开成七八个进程很正常，
  // 以前按 24 个 pid 截断，勾两个浏览器就再也勾不上别的了。
  const MAX_PIDS = 256;
  // 「仅指定」和「排除指定」各存一份进程列表：两边互不影响，切回去还是自己上次勾的。
  let mode = 'exclude-self', pid = 0, selectedPids = [], processPids = [], excludePids = [];
  let autoPickedOnce = false, active = null, activeVideo = null;
  // 当前音频会话的停止函数。画面结束时一并调用：一次共享的画面与声音必须同生同灭，
  // 否则上一场的 loopback 会一直占着播放设备，下一场的声音就起不来。
  let stopAudioSession = null;
  // 声音请求与画面请求几乎同时到达（子页面先要声音、再要画面）：声音对话框里选的
  // 画面来源通过这个 promise 交给 requestVideo 复用，避免连弹两个对话框。
  let pendingVideo = null;
  const labels = { 'exclude-self':'排除桌面壳及子进程', process:'仅指定进程及子进程', 'exclude-process':'排除指定进程及子进程', system:'系统播放音频', none:'不共享声音' };
  const videoLabels = { screen:'整个屏幕（虚拟桌面）', monitor:'指定显示器', window:'指定窗口', system:'系统选择器（旧版）' };
  const lastVideo = { source: 'screen', monitor: '', window: '' };
  // 常见程序的中文名（exe 文件名小写）。房间页的「捕获设置」用同一份清单，
  // 见 源码/frontend/src/modules/piik-share/app-names.ts：两处要一起改，
  // 否则壳自己弹的对话框和页面里的对话框会叫出两个名字。
  const APP_NAMES = {
    'chrome.exe': '谷歌浏览器',
    'msedge.exe': 'Microsoft Edge',
    'firefox.exe': 'Firefox',
    'opera.exe': 'Opera',
    'brave.exe': 'Brave',
    'vivaldi.exe': 'Vivaldi',
    'iexplore.exe': 'Internet Explorer',
    'msedgewebview2.exe': 'Edge WebView',
    'cloudmusic.exe': '网易云音乐',
    'cloudmusic_reporter.exe': '网易云音乐上报',
    'qqmusic.exe': 'QQ 音乐',
    'kugou.exe': '酷狗音乐',
    'kwmusic.exe': '酷我音乐',
    'spotify.exe': 'Spotify',
    'foobar2000.exe': 'foobar2000',
    'potplayermini64.exe': 'PotPlayer',
    'potplayermini.exe': 'PotPlayer',
    'vlc.exe': 'VLC',
    'mpc-hc64.exe': 'MPC-HC',
    'wmplayer.exe': 'Windows Media Player',
    'wechat.exe': '微信',
    'weixin.exe': '微信',
    'wechatappex.exe': '微信小程序',
    'wechatocr.exe': '微信 OCR',
    'wechatutility.exe': '微信工具',
    'qq.exe': 'QQ',
    'qqnt.exe': 'QQ',
    'tim.exe': 'TIM',
    'dingtalk.exe': '钉钉',
    'feishu.exe': '飞书',
    'lark.exe': '飞书',
    'wxwork.exe': '企业微信',
    'wework.exe': '企业微信',
    'telegram.exe': 'Telegram',
    'discord.exe': 'Discord',
    'slack.exe': 'Slack',
    'zoom.exe': 'Zoom',
    'teams.exe': 'Microsoft Teams',
    'ms-teams.exe': 'Microsoft Teams',
    'code.exe': 'VS Code',
    'cursor.exe': 'Cursor',
    'idea64.exe': 'IntelliJ IDEA',
    'pycharm64.exe': 'PyCharm',
    'webstorm64.exe': 'WebStorm',
    'goland64.exe': 'GoLand',
    'devenv.exe': 'Visual Studio',
    'windows terminal.exe': 'Windows 终端',
    'windowsterminal.exe': 'Windows 终端',
    'powershell.exe': 'PowerShell',
    'pwsh.exe': 'PowerShell 7',
    'cmd.exe': '命令提示符',
    'conhost.exe': '控制台窗口主机',
    'explorer.exe': '文件资源管理器',
    'notepad.exe': '记事本',
    'notepad++.exe': 'Notepad++',
    'mspaint.exe': '画图',
    'calc.exe': '计算器',
    'calculatorapp.exe': '计算器',
    'taskmgr.exe': '任务管理器',
    'winword.exe': 'Word',
    'excel.exe': 'Excel',
    'powerpnt.exe': 'PowerPoint',
    'outlook.exe': 'Outlook',
    'onenote.exe': 'OneNote',
    'wps.exe': 'WPS 文字',
    'et.exe': 'WPS 表格',
    'wpp.exe': 'WPS 演示',
    'acrobat.exe': 'Acrobat',
    'acrord32.exe': 'Acrobat Reader',
    'obs64.exe': 'OBS Studio',
    'obs32.exe': 'OBS Studio',
    'steam.exe': 'Steam',
    'steamwebhelper.exe': 'Steam 界面',
    'epicgameslauncher.exe': 'Epic Games',
    'yuanshen.exe': '原神',
    'genshinimpact.exe': '原神',
    'starrail.exe': '崩坏：星穹铁道',
    'bh3.exe': '崩坏 3',
    'zenlesszonezero.exe': '绝区零',
    'launcher.exe': '启动器',
    'mihoyolauncher.exe': '米哈游启动器',
    'hyp.exe': '米哈游启动器',
    'leagueclient.exe': '英雄联盟',
    'leagueclientux.exe': '英雄联盟',
    'cs2.exe': 'Counter-Strike 2',
    'dota2.exe': 'Dota 2',
    'nvidia share.exe': 'NVIDIA 录制',
    'nvcontainer.exe': 'NVIDIA 容器',
    'amdow.exe': 'AMD 录制',
    'everything.exe': 'Everything',
    '7zfm.exe': '7-Zip',
    'winrar.exe': 'WinRAR',
    'idman.exe': 'IDM',
    'thunder.exe': '迅雷',
    'wallpaper64.exe': 'Wallpaper Engine',
    'wallpaper32.exe': 'Wallpaper Engine',
    'dsh next.exe': 'DSH NEXT',
    'zviewerdesktop-share.exe': 'ZViewer 桌面壳',
    'zviewerdesktop.exe': 'ZViewer 桌面壳',
    'zviewer-backend.exe': 'ZViewer 后端服务',
    'zviewer.processhost.exe': 'ZViewer 进程宿主',
    'zviewercli.exe': 'ZViewer CLI',
    'applicationframehost.exe': 'UWP 窗口宿主',
    'runtimebroker.exe': 'Windows 运行时代理',
    'searchhost.exe': 'Windows 搜索',
    'shellexperiencehost.exe': 'Windows 外壳',
    'startmenuexperiencehost.exe': '开始菜单',
    'textinputhost.exe': 'Windows 输入体验',
    'lockscreencontentserverslideshowhostwindow.exe': '锁屏壁纸',
    'svchost.exe': 'Windows 服务宿主',
    'dllhost.exe': 'COM 代理',
    'openlist-desktop.exe': 'OpenList 桌面端',
    'sunshine.exe': 'Sunshine 串流',
    'sunshine-gui.exe': 'Sunshine 串流',
    'mpv.exe': 'mpv',
    'python.exe': 'Python',
    'pythonw.exe': 'Python',
    'node.exe': 'Node.js',
    'java.exe': 'Java',
    'javaw.exe': 'Java',
    'git-bash.exe': 'Git Bash',
    'bash.exe': 'Bash',
    'wsl.exe': 'WSL',
    'vmmem.exe': '虚拟机内存',
    'vmware-vmx.exe': 'VMware 虚拟机',
    'virtualboxvm.exe': 'VirtualBox 虚拟机',
  };
  // 取 exe 文件名：全路径只看最后一段。
  const exeOf = value => { const text = String(value || '').trim(); const parts = text.split(/[\\/]/); return (parts[parts.length - 1] || '').trim(); };
  // exe 文件名 → 中文名；没收录时退回文件名，别用「未知程序」把信息抹掉。
  const displayNameOf = exe => APP_NAMES[String(exe || '').toLowerCase()] || exe;

  function bridge() { return window.go?.main?.App; }
  function errorText(error) { return String(error?.message || error).replace(/^.*Error: /, ''); }
  // 壳侧诊断：子页面看不到这里的判断，出问题只能靠日志（profile/logs/share-diag.log）。
  function diag(line) {
    try { void window.go?.main?.App?.ShareDiag?.(String(line)); } catch (error) { /* 诊断失败不影响共享 */ }
  }

  // 对话框里的字段：小标题 + 控件，单独一行。
  function field(text, control) {
    const wrapper = document.createElement('label');
    wrapper.style.display = 'block';
    wrapper.style.marginTop = '12px';
    const title = document.createElement('span');
    title.textContent = text;
    title.style.display = 'block';
    title.style.marginBottom = '4px';
    title.style.color = 'var(--text-secondary)';
    title.style.fontSize = '12px';
    wrapper.append(title, control);
    return wrapper;
  }
  function note(text) {
    const line = document.createElement('p');
    line.textContent = text;
    line.hidden = true;
    return line;
  }
  function newId() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }

  // ---------- 声音来源 ----------
  // 进程列表不用 <select> 下拉：WebView2 的原生弹出层会被窗口边缘裁掉，
  // 上次就出现「选择菜单被挡住」。这里改成框内的可滚动列表 + 过滤输入框，
  // 永远在当前窗口里显示，进程再多也只是列表内部滚动。
  // 进程选择不用 <select> 的原生弹出层（WebView2 会把它裁到窗口外），也不要求
  // 按住 Ctrl 多选：一律画成框内的复选框列表，排除多个进程时逐项勾选即可。
  function audioFields(root) {
    const modes = document.createElement('select'), filter = document.createElement('input');
    const refresh = document.createElement('button');
    const box = document.createElement('div'), hint = note('');
    const summary = document.createElement('p');
    summary.style.cssText = 'margin:4px 0 0;font-size:12px;color:var(--text-secondary);';
    modes.ariaLabel = '声音来源';
    filter.type = 'search';
    filter.placeholder = '按程序名或 exe 过滤';
    filter.style.cssText = 'width:100%;max-width:320px;padding:4px 6px;box-sizing:border-box;';
    box.setAttribute('role', 'group');
    box.ariaLabel = '目标程序';
    box.style.cssText = 'width:100%;max-width:360px;max-height:190px;overflow:auto;border:1px solid var(--border-strong,#c9cdd4);border-radius:8px;padding:4px 6px;box-sizing:border-box;background:var(--surface-raised,#fff);';
    refresh.textContent = '刷新进程';
    let programRows = [];
    for (const [key, label] of Object.entries(labels)) modes.add(new Option(label, key));
    modes.value = mode;
    const boxField = field('目标程序', box), filterField = field('筛选程序', filter);
    const needsPid = () => mode === 'process' || mode === 'exclude-process';
    // 两种进程模式各用各的列表：勾过的「要排除」不会跑进「仅指定」，反之亦然。
    const activeList = () => (mode === 'process' ? processPids : excludePids);
    const applyList = list => {
      const unique = Array.from(new Set(list.filter(value => value > 0))).sort((a, b) => a - b);
      const capped = unique.slice(0, MAX_PIDS);
      if (mode === 'process') processPids = capped;
      else excludePids = capped;
      selectedPids = capped;
      pid = capped[0] || 0;
    };
    // 一个 exe 文件一行（不是按 exe 文件名）：同一个程序可能装在两处，
    // 按名字合并会让「只排除一个」把另一份也静音掉。没有路径的老列表退回按名字。
    const groupPrograms = entries => {
      const groups = new Map();
      for (const row of entries) {
        const path = String(row.path || '').trim();
        // exe 名保留原始大小写给人看，键一律小写（同一份文件不该因为大小写算两行）。
        const exe = exeOf(path || row.name) || ('pid-' + row.pid);
        const exeKey = exe.toLowerCase();
        const key = path ? path.toLowerCase() : exeKey;
        let group = groups.get(key);
        if (!group) {
          group = { key, exe, name: displayNameOf(exeKey) || ('PID ' + row.pid), path, pids: [] };
          groups.set(key, group);
        }
        group.pids.push(row.pid);
      }
      return Array.from(groups.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.exe.localeCompare(b.exe));
    };
    const programLabel = program => {
      const exe = program.exe || program.name;
      const name = String(program.name || '').trim();
      const label = name && name.toLowerCase() !== exe.toLowerCase() ? name + ' (' + exe + ')' : exe;
      return label + (program.pids.length > 1 ? ' · ×' + program.pids.length : '');
    };
    // 「排除指定程序」默认勾上桌面壳自己（及其 WebView2 子进程），用户仍可取消。
    const shellPids = () => {
      const pids = [];
      for (const program of programRows) {
        if (/zviewerdesktop-share|msedgewebview2/i.test(program.exe || program.name)) pids.push(...program.pids);
      }
      return Array.from(new Set(pids)).sort((a, b) => a - b).slice(0, MAX_PIDS);
    };
    const draw = () => {
      const keyword = filter.value.trim().toLowerCase();
      box.replaceChildren();
      if (!programRows.length) {
        const empty = document.createElement('p');
        empty.textContent = '（没有读到程序，点刷新重试）';
        empty.style.cssText = 'margin:6px;font-size:12px;color:var(--text-secondary);';
        box.append(empty);
        summary.textContent = '';
        return;
      }
      const picked = new Set(activeList());
      for (const program of programRows) {
        if (keyword && !(program.name + ' ' + program.exe).toLowerCase().includes(keyword)) continue;
        const item = document.createElement('label');
        item.style.cssText = 'display:flex;align-items:center;gap:8px;padding:3px 4px;font:13px/1.5 system-ui,sans-serif;cursor:pointer;border-radius:6px;';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.name = 'zv-share-program';
        check.value = program.key;
        check.checked = program.pids.some(value => picked.has(value));
        check.onchange = () => toggleProgram(program, check.checked);
        const text = document.createElement('span');
        text.textContent = programLabel(program);
        item.append(check, text);
        item.title = programLabel(program) + ' · PID ' + program.pids.join(', ');
        box.append(item);
      }
      const count = picked.size;
      if (!count) {
        summary.textContent = mode === 'process' ? '未选择程序：请勾选要共享声音的程序' : '未选择程序：请勾选要排除的程序';
      } else {
        const programsPicked = programRows.filter(program => program.pids.some(value => picked.has(value))).length;
        summary.textContent = '已选择 ' + programsPicked + ' 个程序（共 ' + count + ' 个进程）';
      }
    };
    const toggleProgram = (program, checked) => {
      const next = new Set(activeList());
      if (checked) {
        for (const value of program.pids) {
          if (next.size >= MAX_PIDS) break;
          next.add(value);
        }
      } else {
        for (const value of program.pids) next.delete(value);
      }
      applyList(Array.from(next));
      draw();
    };
    const sync = () => {
      mode = modes.value;
      boxField.hidden = filterField.hidden = refresh.hidden = summary.hidden = !needsPid();
      if (needsPid()) {
        applyList(activeList());
        // 第一次进「排除指定进程」：默认勾上壳自己，用户取消后不再自动加回。
        if (mode === 'exclude-process' && !excludePids.length && !autoPickedOnce) {
          const shell = shellPids();
          if (shell.length) {
            applyList(shell);
            autoPickedOnce = true;
          }
        }
      }
      draw();
    };
    modes.onchange = sync;
    filter.oninput = draw;
    const load = async () => {
      try {
        const source = await bridge().ScreenShareSources();
        const seen = new Set();
        const entries = [];
        for (const row of source || []) {
          if (!row || !row.pid || seen.has(row.pid)) continue;
          seen.add(row.pid);
          entries.push({ pid: row.pid, name: row.process || row.title || '未命名进程', path: row.path || '' });
        }
        programRows = groupPrograms(entries);
        const known = new Set(entries.map(row => row.pid));
        // 进程关掉之后会从列表里消失：两份选择都按现存 pid 过滤一次。
        processPids = processPids.filter(value => known.has(value));
        excludePids = excludePids.filter(value => known.has(value));
        if (!programRows.length) { processPids = []; excludePids = []; }
        if (!excludePids.length && mode === 'exclude-process' && !autoPickedOnce) {
          const shell = shellPids();
          if (shell.length) {
            excludePids = shell;
            autoPickedOnce = true;
          }
        }
        applyList(activeList());
      } catch (e) {
        programRows = [];
        processPids = [];
        excludePids = [];
        applyList([]);
        hint.textContent = String(e);
        hint.hidden = false;
        draw();
        return;
      }
      draw();
    };
    refresh.onclick = () => void load();
    root.append(field('声音来源', modes), filterField, boxField, summary, refresh);
    sync();
    void load();
  }

  // ---------- 画面来源 ----------
  // 显示器列表来自 Go 的 Screens()（序号从 1 起，与 Windows 显示编号一致），
  // 窗口列表复用现有的 ScreenShareSources()（id 就是 hwnd 十六进制）。
  function videoPicker(root, initial) {
    const source = document.createElement('select');
    for (const [key, label] of Object.entries(videoLabels)) source.add(new Option(label, key));
    source.value = initial && videoLabels[initial] ? initial : lastVideo.source;
    const detail = document.createElement('select');
    const detailField = field('选择目标', detail);
    detailField.hidden = true;
    const hint = note('');
    root.append(field('画面来源', source), detailField, hint);

    let monitors = null, windows = null, ticket = 0;
    const readMonitors = async () => {
      if (monitors) return monitors;
      try {
        const rows = await bridge().Screens();
        monitors = (Array.isArray(rows) ? rows : []).map((row, position) => {
          const index = Number.isInteger(row?.index) ? row.index : position + 1;
          const name = row?.name || ('显示器 ' + index);
          const size = row?.width && row?.height ? ' · ' + row.width + '×' + row.height : '';
          return { value: String(index), label: name + (row?.primary ? ' · 主屏' : '') + size };
        });
      } catch (e) {
        monitors = [];
        hint.textContent = '读取显示器失败：' + errorText(e);
        hint.hidden = false;
      }
      return monitors;
    };
    const readWindows = async () => {
      if (windows) return windows;
      try {
        const rows = await bridge().ScreenShareSources();
        windows = (Array.isArray(rows) ? rows : [])
          .filter(row => row && typeof row.id === 'string' && row.id)
          .map(row => ({
            value: row.id,
            label: (row.title || '未命名窗口') + (row.process ? ' · ' + row.process : '') + (row.pid ? ' · PID ' + row.pid : ''),
          }));
      } catch (e) {
        windows = [];
        hint.textContent = '读取窗口失败：' + errorText(e);
        hint.hidden = false;
      }
      return windows;
    };

    const sync = async () => {
      const kind = source.value;
      lastVideo.source = kind;
      hint.hidden = true;
      if (kind !== 'monitor' && kind !== 'window') {
        detailField.hidden = true;
        detail.replaceChildren();
        return;
      }
      detailField.hidden = false;
      const current = ++ticket;
      detail.replaceChildren(new Option(kind === 'monitor' ? '正在读取显示器…' : '正在读取窗口…', ''));
      const rows = kind === 'monitor' ? await readMonitors() : await readWindows();
      if (current !== ticket || source.value !== kind) return;
      detail.replaceChildren();
      for (const row of rows) detail.add(new Option(row.label, row.value));
      // 窗口可能很多，下拉弹出层同样会被窗口边缘裁掉：改成框内可滚动列表。
      detail.size = kind === 'window' ? Math.min(Math.max(rows.length, 2), 8) : 1;
      detail.style.cssText = kind === 'window'
        ? 'width:100%;max-width:340px;min-width:260px;font:13px/1.5 system-ui,sans-serif;'
        : '';
      const wanted = kind === 'monitor' ? lastVideo.monitor : lastVideo.window;
      if (wanted && rows.some(row => row.value === wanted)) detail.value = wanted;
      else if (rows[0]) detail.value = rows[0].value;
      if (!rows.length) {
        hint.textContent = kind === 'monitor' ? '没有检测到可用显示器。' : '没有找到可共享的窗口；先打开目标窗口再刷新重试。';
        hint.hidden = false;
      }
    };
    source.addEventListener('change', () => void sync());
    detail.addEventListener('change', () => {
      if (source.value === 'monitor') lastVideo.monitor = detail.value;
      else lastVideo.window = detail.value;
    });
    void sync();

    return {
      value() {
        const kind = source.value;
        if (kind === 'monitor') lastVideo.monitor = detail.value;
        if (kind === 'window') lastVideo.window = detail.value;
        return { kind, target: kind === 'monitor' || kind === 'window' ? detail.value : '' };
      },
      valid() {
        const kind = source.value;
        if (kind !== 'monitor' && kind !== 'window') return true;
        if (detail.value) return true;
        hint.textContent = kind === 'monitor' ? '还没有选择显示器。' : '还没有选择窗口。';
        hint.hidden = false;
        return false;
      },
    };
  }

  // 统一的模态框：确认/取消/Esc/父页面重载/pagehide/子页面 stop 都能结束它。
  // WebView2 里 window.confirm 会阻塞渲染线程，所以一律用 <dialog>。
  function showDialog(frame, port, title, intro, build, allowText) {
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      // 壳的样式表不一定给 dialog 排版，这里直接写死，保证任何主题下都看得见。
      dialog.style.cssText = 'position:fixed;margin:auto;z-index:2147483647;min-width:320px;max-width:min(560px,90vw);padding:20px 22px;border:1px solid rgba(127,127,127,.45);border-radius:14px;background:#fff;color:#141414;box-shadow:0 24px 64px rgba(0,0,0,.42);font:14px/1.6 system-ui,sans-serif;';
      if (!document.getElementById('zv-dialog-style')) {
        const style = document.createElement('style');
        style.id = 'zv-dialog-style';
        style.textContent = 'dialog[open]::backdrop{background:rgba(0,0,0,.45)}';
        document.head.append(style);
      }
      const body = document.createElement('div');
      const heading = document.createElement('h2');
      heading.textContent = title;
      const tip = document.createElement('p');
      tip.textContent = intro;
      body.append(heading, tip);
      const actions = document.createElement('div');
      const allow = document.createElement('button');
      allow.textContent = allowText || '确认共享';
      const cancel = document.createElement('button');
      cancel.textContent = '取消';
      actions.append(allow, cancel);
      dialog.append(body, actions);

      let control = null, settled = false;
      const finish = confirmed => {
        if (settled) return;
        if (confirmed && control?.valid && !control.valid()) return;
        settled = true;
        frame.removeEventListener('load', dismiss);
        window.removeEventListener('pagehide', dismiss);
        port.removeEventListener('message', onPortMessage);
        const value = confirmed && control?.value ? control.value() : null;
        if (dialog.open) dialog.close();
        dialog.remove();
        resolve({ confirmed, value });
      };
      const dismiss = () => finish(false);
      const onPortMessage = event => { if (event.data?.type === 'stop') dismiss(); };
      control = build(body);
      allow.onclick = () => finish(true);
      cancel.onclick = dismiss;
      dialog.addEventListener('cancel', dismiss);
      dialog.addEventListener('close', dismiss);
      frame.addEventListener('load', dismiss);
      window.addEventListener('pagehide', dismiss);
      port.addEventListener('message', onPortMessage);
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  // ---------- 页面捕获参数 ----------
  // 房间网页上的「捕获设置」弹窗把参数直接带过来：只要参数合法就不再弹壳的确认框，
  // 直接按参数开采集；参数缺失（旧页面/网页端在浏览器里）才回退到壳自己的对话框。
  function normalizeVideoParams(params) {
    if (!params || typeof params !== 'object') return null;
    const kind = String(params.kind || '');
    if (!['screen', 'monitor', 'window'].includes(kind)) return null;
    const target = String(params.target || '').trim();
    if (kind !== 'screen' && !target) return null;
    return { kind, target: kind === 'screen' ? '' : target };
  }
  function normalizeCaptureOptions(options) {
    if (!options || typeof options !== 'object') return null;
    const clamp = (value, min, max) => {
      const number = Math.round(Number(value));
      return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : 0;
    };
    // 抓取方式：页面「捕获设置」选的那一档，看不懂的值交给 Go 侧收成 bitblt。
    const method = String(options.method || '').toLowerCase();
    const normalized = {
      fps: clamp(options.fps, 5, 60),
      maxWidth: clamp(options.maxWidth, 320, 3840),
      quality: clamp(options.quality, 30, 95),
      method: ['bitblt', 'wgc', 'auto'].includes(method) ? method : '',
    };
    return normalized.fps || normalized.maxWidth || normalized.quality || normalized.method
      ? normalized
      : null;
  }
  // 多进程：Windows 的进程环回一次只能覆盖一棵进程树，多选由原生层合成——
  // 「仅指定」是几路 include 相加，「排除」是系统混音减去每一路 include。
  // 两种模式都把 pid 列表原样往下传。
  function normalizePidList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    for (const item of list) {
      const value = Math.round(Number(item));
      if (Number.isFinite(value) && value > 0 && value <= 0xffffffff) seen.add(value);
      if (seen.size >= MAX_PIDS) break;
    }
    return Array.from(seen).sort((a, b) => a - b);
  }
  // 程序名（exe 名）：页面按程序记住选择，pid 过期时靠它找回目标。
  function normalizeNames(list) {
    if (!Array.isArray(list)) return [];
    const names = [], seen = new Set();
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const name = item.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(name);
      if (names.length >= 8) break;
    }
    return names;
  }
  function normalizeAudioParams(params) {
    if (!params || typeof params !== 'object') return null;
    const mode = String(params.mode || '');
    if (!labels[mode]) return null;
    let pid = Math.max(0, Math.round(Number(params.pid) || 0));
    const pids = normalizePidList(params.pids);
    const names = normalizeNames(params.names);
    if (!pids.length && pid) pids.push(pid);
    // 进程模式可以只带程序名：pid 会在 Go 侧按当前进程表重新解析。
    if ((mode === 'process' || mode === 'exclude-process') && !pids.length && !names.length) return null;
    if (!pid || !pids.includes(pid)) pid = pids[0] || 0;
    return { mode, pid, pids: mode === 'process' || mode === 'exclude-process' ? pids : [], names };
  }

  // 页面的「捕获设置」弹窗要显示器与窗口/进程列表：合并两路原生列表一次性回给页面。
  async function requestSources(frame, port) {
    const app = bridge();
    const reply = payload => {
      try { port.postMessage(payload); } catch (e) { /* 端口已关闭 */ }
      try { port.close(); } catch (e) { /* 已关闭 */ }
    };
    if (!app) { reply({ type: 'sources', screens: [], windows: [], processes: [], error: '桌面桥接未就绪' }); return; }
    let screens = [], windows = [], processes = [], error = '';
    try {
      const rows = await app.Screens();
      screens = (Array.isArray(rows) ? rows : []).map((row, position) => ({
        index: Number.isInteger(row?.index) ? row.index : position + 1,
        name: row?.name || '',
        width: row?.width || 0,
        height: row?.height || 0,
        primary: Boolean(row?.primary),
      }));
    } catch (e) { error = errorText(e); }
    try {
      const rows = await app.ScreenShareSources();
      const all = Array.isArray(rows) ? rows.filter(row => row && row.pid) : [];
      windows = all
        .filter(row => typeof row.id === 'string' && row.id)
        .map(row => ({ id: row.id, title: row.title || '', pid: row.pid || 0, process: row.process || '', path: row.path || '' }));
      // 进程列表要看全部进程，包括「没有窗口的」和壳自己：
      // 声音来源选「排除指定进程」时，用户经常正是要排除壳（哪怕默认已经排除了）。
      const seenPid = new Set();
      for (const row of all) {
        if (seenPid.has(row.pid)) continue;
        seenPid.add(row.pid);
        const name = String(row.process || row.title || '').trim();
        processes.push({ pid: row.pid, name: name || ('PID ' + row.pid), path: row.path || '' });
      }
      processes.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.pid - b.pid);
    } catch (e) { error = error || errorText(e); }
    diag('sources requested: screens=' + screens.length + ' windows=' + windows.length + ' processes=' + processes.length + (error ? ' error=' + error : ''));
    reply({ type: 'sources', screens, windows, processes, error });
  }

  function mount(root) {
    root.innerHTML = '<h2>房间屏幕共享</h2><p>捕获由桌面壳提供：在「网页端」房间页的「捕获设置」里选画面来源、声音来源和采集参数，然后点开始共享。这里可以先用下面的下拉框预览本机的进程与音频来源。</p>';
    if (!bridge()) return;
    audioFields(root);
  }

  // 声音请求：页面带了参数就直接开；没带才弹壳的对话框（声音与画面一起选）。
  async function request(frame, port, request) {
    const app = bridge();
    const fail = message => { try { port.postMessage({ type: 'error', message: String(message) }); } catch (e) { /* 端口已关闭 */ } };
    diag('audio request: bridge=' + Boolean(app) + ' active=' + String(active) + ' request=' + JSON.stringify(request || null));
    if (!app) { fail('桌面桥接未就绪'); try { port.close(); } catch (e) { /* 已关闭 */ } return; }
    // 共享中改「捕获设置」：页面会先停旧的一路，但 stop 是异步送达的。
    // 这里直接让新会话接管，别把「实时生效」挡成一句报错。
    if (active) {
      diag('audio supersede active=' + String(active));
      if (stopAudioSession) stopAudioSession();
      active = null;
    }
    active = 'permission';
    // 先告诉子页面「框马上出来」：它那边的授权死线会放宽，用户慢慢选也不会被催。
    port.postMessage({ type: 'pending' });

    const explicit = normalizeAudioParams(request?.params);
    let accepted = true, pickedVideo = null, audio = explicit;
    if (explicit) {
      // 页面上的「捕获设置」已经问过用户了，这里不再弹框。
      mode = explicit.mode;
      pid = explicit.pid;
      selectedPids = explicit.pids.slice();
      pid = explicit.pid || selectedPids[0] || 0;
      // 页面传来的是「当前模式」的选择：只覆盖它自己那一份，别串到另一种模式。
      if (explicit.mode === 'process') processPids = selectedPids.slice();
      if (explicit.mode === 'exclude-process') {
        excludePids = selectedPids.slice();
        autoPickedOnce = true;
      }
      active = null;
      diag('audio params from page: ' + JSON.stringify(explicit));
    } else {
      let resolveChoice = () => {};
      const choice = new Promise(resolve => { resolveChoice = resolve; });
      const pending = { promise: choice, at: Date.now() };
      pendingVideo = pending;
      try {
        const result = await showDialog(frame, port, '选择本次共享的声音与画面',
          '声音与画面可以分别选择。画面由桌面壳原生采集；选「系统选择器」则沿用旧的系统弹窗。',
          body => {
            audioFields(body);
            const picker = videoPicker(body);
            return {
              value: () => ({
                audio: { mode, pid, pids: selectedPids.slice() },
                video: picker.value(),
              }),
              valid: () => picker.valid(),
            };
          }, '开始共享');
        accepted = result.confirmed;
        if (accepted) {
          pickedVideo = result.value?.video || null;
          audio = result.value?.audio || null;
        }
        diag('audio dialog confirmed=' + accepted + ' audio=' + JSON.stringify(audio) + ' video=' + JSON.stringify(pickedVideo));
      } finally {
        active = null;
        // 无论确认还是取消都兑现，等着的 requestVideo 不会悬空。
        resolveChoice(pickedVideo);
        setTimeout(() => { if (pendingVideo === pending) pendingVideo = null; }, 30000);
      }
    }
    if (!accepted) { fail('已取消共享声音'); port.close(); return; }
    const selected = audio?.mode || mode;
    // 两种进程模式都按「程序」多选：pids 是勾选出来的全部进程，pid 只作首项兼容旧接口，
    // names 是程序名（pid 过期时 Go 侧按名字重新解析）。
    const targets = (selected === 'process' || selected === 'exclude-process') ? (audio?.pids || []).slice() : [];
    const names = Array.isArray(audio?.names) ? audio.names.slice() : [];
    const target = targets[0] || (audio ? audio.pid : pid) || 0;
    if (selected === 'none') { port.postMessage({ type: 'ready', mode: 'none' }); port.close(); return; }
    if (selected === 'process' && !target && !targets.length && !names.length) { fail('请先在对话框里勾选要共享声音的程序'); port.close(); return; }
    if (selected === 'exclude-process' && !targets.length && !names.length) { fail('请先在对话框里勾选要排除的程序'); port.close(); return; }

    const id = newId();
    active = id;
    let closed = false;
    const data = window.runtime.EventsOn('share-audio-data', (key, text) => {
      if (key !== id || closed) return;
      const bytes = Uint8Array.from(atob(text), c => c.charCodeAt(0));
      port.postMessage({ type: 'pcm', data: bytes.buffer }, [bytes.buffer]);
    });
    const ended = window.runtime.EventsOn('share-audio-ended', (key, message) => {
      if (key === id) { if (!closed) fail(message || '音频共享已停止'); stop(); }
    });
    function stop() {
      if (closed) return;
      closed = true;
      active = null;
      if (stopAudioSession === stop) stopAudioSession = null;
      diag('audio stop id=' + id);
      data(); ended();
      frame.removeEventListener('load', stop);
      window.removeEventListener('pagehide', stop);
      port.removeEventListener('message', onStop);
      void app.StopShareAudio(id);
      port.close();
    }
    const onStop = event => { if (event.data?.type === 'stop') stop(); };
    port.addEventListener('message', onStop);
    frame.addEventListener('load', stop);
    window.addEventListener('pagehide', stop);
    stopAudioSession = stop;
    try {
      await app.StartShareAudio(id, selected, target, targets, names);
      diag('audio started mode=' + selected + ' pid=' + target + ' pids=' + JSON.stringify(targets) + ' names=' + JSON.stringify(names));
      // 启动期间页面可能已经放弃共享：这里补一次停止，别留下没人读的采集。
      if (closed) { void app.StopShareAudio(id); return; }
      port.postMessage({ type: 'ready', mode: 'pcm' });
    } catch (e) {
      diag('audio start failed: ' + errorText(e));
      if (!closed) fail(errorText(e));
      stop();
    }
  }

  // 画面请求：确认后启动 Go 原生采集，把 ws 地址交给子页面。
  async function requestVideo(frame, port, request) {
    const app = bridge();
    const fail = (message, extra) => {
      try { port.postMessage({ type: 'video-error', message: String(message), ...(extra || {}) }); } catch (e) { /* 端口已关闭 */ }
    };
    diag('video request: bridge=' + Boolean(app) + ' active=' + String(activeVideo) + ' request=' + JSON.stringify(request || null));
    if (!app) { fail('仅桌面版可用'); port.close(); return; }
    if (activeVideo === 'pending') { fail('正在选择共享画面，请稍候'); port.close(); return; }
    // 旧画面先别停：切到不可用的目标时（窗口最小化/已关闭）必须原样保留它，
    // 否则用户改一次设置就把正在进行的共享弄黑屏。
    const previousId = activeVideo;
    if (previousId) diag('video supersede active=' + String(previousId));

    activeVideo = 'pending';
    // 同上：对话框可能停留很久，先让子页面把 20s 死线换成宽限。
    try { port.postMessage({ type: 'video-pending' }); } catch (e) { /* 端口已关闭 */ }
    let aborted = false;
    // 对话框阶段的 stop 只记标记；开始采集后这里换成真正的停止逻辑。
    let stopCapture = () => { aborted = true; };
    const onPortMessage = event => { if (event.data?.type === 'stop') stopCapture(); };
    port.addEventListener('message', onPortMessage);
    const release = () => {
      activeVideo = null;
      port.removeEventListener('message', onPortMessage);
      port.close();
    };

    const explicitVideo = normalizeVideoParams(request?.params);
    const captureOptions = normalizeCaptureOptions(request?.options);
    let picked = explicitVideo;
    if (explicitVideo) {
      diag('video params from page: ' + JSON.stringify(explicitVideo) + ' options=' + JSON.stringify(captureOptions));
    } else {
      try {
        const waiting = pendingVideo;
        if (waiting && Date.now() - waiting.at < 30000) {
          // 声音对话框已经/正在让用户选画面：直接复用，不再弹第二个框。
          picked = await waiting.promise;
          if (pendingVideo === waiting) pendingVideo = null;
        } else {
          if (pendingVideo === waiting) pendingVideo = null;
          const requested = typeof request?.kind === 'string' ? request.kind : '';
          const initial = videoLabels[requested] ? requested : '';
          const result = await showDialog(frame, port, '选择本次共享的画面',
            '画面由桌面壳原生采集，确认后开始推流。', body => videoPicker(body, initial), '开始共享');
          picked = result.confirmed ? result.value : null;
        }
      } catch (e) {
        if (!aborted) fail(errorText(e));
        release();
        return;
      }
    }
    diag('video picked=' + JSON.stringify(picked) + ' aborted=' + aborted + ' options=' + JSON.stringify(captureOptions));
    // 用户在选的时候子页面已经放弃（超时/回退）：安静收尾，不再启动采集。
    if (aborted) { activeVideo = previousId; release(); return; }
    if (!picked) { activeVideo = previousId; fail('用户取消', { code: 'cancelled' }); release(); return; }
    if (picked.kind === 'system') { activeVideo = previousId; fail('fallback'); release(); return; }

    const kind = picked.kind === 'monitor' || picked.kind === 'window' ? picked.kind : 'screen';
    const target = picked.target || '';
    // 先问壳这个目标采不采得到，再决定是否停掉正在跑的那一路。
    diag('video validate start kind=' + kind + ' target=' + target);
    try {
      // 绑定本身也可能卡住（壳正在收尾上一路采集），最多等 1.5 秒就按“可用”继续。
      const reason = typeof app.ValidateCaptureTarget === 'function'
        ? await Promise.race([
            app.ValidateCaptureTarget(kind, target),
            new Promise(resolve => setTimeout(() => resolve(''), 1500)),
          ])
        : '';
      if (reason) {
        diag('video target rejected: ' + reason);
        activeVideo = previousId;
        fail(reason);
        release();
        return;
      }
      diag('video validate ok');
    } catch (e) { diag('video validate error: ' + errorText(e)); }

    // 不再在这里等 StopScreenCapture 返回：Go 侧的 begin 会让新会话直接接管，
    // 之前先停旧的再开新的，一次停不下来页面就永远卡在「正在请求权限」。
    const id = newId();
    activeVideo = id;
    let closed = false;
    let offEnded = () => {};
    // 这一路画面启动时的声音会话：只有它还在台上时才跟着停，
    // 否则重采时旧画面的收尾会把刚起来的新声音一起掐掉。
    const pairedAudioStop = stopAudioSession;
    stopCapture = () => {
      if (closed) return;
      closed = true;
      activeVideo = null;
      aborted = true;
      offEnded();
      frame.removeEventListener('load', stopCapture);
      window.removeEventListener('pagehide', stopCapture);
      port.removeEventListener('message', onPortMessage);
      void app.StopScreenCapture(id);
      port.close();
      // 画面停了，这一场的声音也必须立刻停：共用一套播放设备，
      // 残留的 loopback 会让下一次共享「没有声音」。
      if (stopAudioSession && stopAudioSession === pairedAudioStop) {
        stopAudioSession();
        diag('audio stopped with video id=' + id);
      }
    };
    offEnded = window.runtime.EventsOn('share-video-ended', (key, message) => {
      if (key !== id) return;
      if (!closed) fail(message || '画面共享已停止');
      stopCapture();
    });
    frame.addEventListener('load', stopCapture);
    window.addEventListener('pagehide', stopCapture);
    try {
      // 页面带了采集参数就走带参数的接口；老壳没有这个绑定时退回默认参数。
      const wsUrl = typeof app.StartScreenCaptureWithOptions === 'function'
        ? await app.StartScreenCaptureWithOptions(id, kind, target, captureOptions || {})
        : await app.StartScreenCapture(id, kind, target);
      diag('video capture started kind=' + kind + ' target=' + target + ' url=' + wsUrl);
      if (closed) { void app.StopScreenCapture(id); return; }
      port.postMessage({ type: 'video-ready', wsUrl, kind });
    } catch (e) {
      diag('video start failed: ' + errorText(e));
      if (!closed) fail(errorText(e));
      stopCapture();
    }
  }

  window.ZViewerScreenShare = { mount, request, requestVideo, requestSources };
})();
