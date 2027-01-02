(() => {
  'use strict';
  const ui = window.ZViewerUI;
  if (!ui || !window.zviewerDesktop) return;
  const { state, icon, esc, heading, button, notice, tutorial } = ui;
  const $ = selector => document.querySelector(selector);
  const labels = { stopped: '未启动', starting: '启动中', running: '运行中', stopping: '停止中', error: '异常', degraded: '待检查', connecting: '连接中', registered: '代理已注册', missing: '待下载' };
  let initialized = false, busy = false, serviceDraft = null, cliEmbedPending = false, ipv6Pending = false, ipv6Tried = false, webEnsurePending = false, previousBackend = null;
  function current() { return state.server.active || state.config; }
  function pill(status) { return `<span class="pill ${['running','registered'].includes(status) ? 'green' : ''}"><i></i>${labels[status] || status}</span>`; }
  function activity() {
    return state.events.slice(0, 3).map(e => `<div class="activity"><span class="activity-dot"></span><div><strong>${esc({ console: '控制台', backend: '主服务', voice: '语音', cert: 'HTTPS 证书', frp: 'FRP 穿透', tunnel: 'Cloudflare 隧道', cli: '高画质代理', update: '软件更新' }[e.source] || e.source)}</strong><p>${esc(e.message)}</p></div><time>${esc(e.time)}</time></div>`).join('');
  }
  function overview() {
    const s = state.server, c = current();
    const card = (title, text, name, status, info, pid = s.pid) => `<article class="service-card"><div class="service-top"><span class="icon-box">${icon(name)}</span>${pill(status)}</div><div><h3>${title}</h3><p>${text}</p></div><div class="service-meta"><span>${info}</span><code>${status === 'running' && pid ? `PID ${pid}` : labels[status] || status}</code></div></article>`;
    // 外部托管：后端由 start.sh / start.ps1 / 容器入口拉起，控制台只负责发现
    // 与转发停止请求。容器里停后端会连带停容器，所以按钮只说「重启服务」。
    const external = s.backendSource === 'external';
    const container = Boolean(s.container);
    const restartOnly = Boolean(s.pid) && external && container;
    const runLabel = restartOnly ? '重启服务' : s.pid ? '停止服务' : '启动服务';
    const runAction = restartOnly ? 'restart' : 'toggle-run';
    const runIcon = restartOnly ? 'refresh' : s.pid ? 'stop' : 'play';
    const health = s.backend === 'running'
      ? (external ? (container ? '容器入口托管' : '启动脚本托管') : '健康检查通过')
      : '等待启动';
    // 第三张卡展示内置 CLI（高画质代理）：可用性取自运行包里是否带 ZViewerCLI，
    // 端口优先用实际监听端口，进程未起来时退回配置里的端口。
    const cli = s.cli || { state: 'stopped', available: false };
    const cliPort = cli.activePort || (c.cli && c.cli.port) || 9333;
    const cliInfo = cli.available === false ? '未检测到 CLI' : `127.0.0.1:${cliPort}`;
    return heading('服务总览', '本机服务的运行状态。') +
      `<section class="hero"><div class="hero-copy"><h2>${s.backend === 'running' ? '服务运行中' : s.backend === 'starting' ? '服务启动中' : '服务未启动'}</h2><p>${c.https ? 'https' : 'http'}://localhost:${esc(c.port)}<br>${c.bindHost === '127.0.0.1' ? '仅本机访问' : c.bindHost === '0.0.0.0' ? '局域网 IPv4' : '所有地址 · IPv4 + IPv6'} · ${health}</p><div class="hero-actions">${button(runLabel, runAction, runIcon, 'primary')}${button('打开网页端','open-web','globe','primary')}<button class="text-button" data-action="open-manager">打开管理页面 ${icon('external')}</button></div></div></section>` +
      `<div class="section-title"><h2>服务状态</h2><button class="text-button" data-nav="settings">监听端口 ${esc(c.port)} · 修改设置 ${icon('arrow')}</button></div><div class="service-grid">${card('ZViewer 主服务','网页与 API','server',s.backend,`${c.port} / TCP`)}${card('语音与推流','媒体服务','mic',s.voice,`媒体 UDP ${c.port} / RTMP ${c.rtmpPort}`)}${card('高画质代理','ZViewerCLI 代理','terminal',cli.state,cliInfo,cli.pid)}</div>` +
      `<div class="bottom-grid"><section><div class="section-title"><h2>常用操作</h2><small>快捷入口</small></div><div class="setup-list"><button class="setup-row" data-nav="cert"><span class="step">${icon('lock')}</span><div><strong>签发本机 HTTPS 证书</strong><p>localhost</p></div>${icon('arrow')}</button><button class="setup-row" data-nav="connect"><span class="step">${icon('cloud')}</span><div><strong>新手推荐：Cloudflare Tunnel</strong><p>一键启动，无需额外配置</p></div>${icon('arrow')}</button><button class="setup-row" data-nav="settings"><span class="step">${icon('settings')}</span><div><strong>修改监听端口</strong><p>下次启动生效</p></div>${icon('arrow')}</button></div></section><section><div class="section-title"><h2>最近活动</h2><button class="text-button" data-nav="logs">全部日志 ${icon('arrow')}</button></div><div class="activity-list">${activity()}</div></section></div><div class="footnote">${icon('info')}显示本地进程状态。</div>`;
  }
  // 小白启动：只保留「一键启动 → 复制地址 → 发给朋友」三件事。
  // 进度直接取快照里的 quickStart / tunnel / mesh / components，不在前端维护第二份状态。
  function beginner() {
    const s = state.server, c = current();
    const port = c.port || 3333, scheme = c.https ? 'https' : 'http';
    const quick = s.quickStart || { active: false, stopping: false, step: '', message: '', error: '' };
    const tunnel = s.tunnel || null, mesh = s.mesh || null;
    const cfComp = s.components?.cloudflared || { available: true, state: 'ready', progress: 0, message: '' };
    const etComp = s.components?.easytier || { available: true, state: 'ready', progress: 0, message: '' };
    const tunnelLabels = { stopped: '未启动', checking: '检查更新', downloading: '下载组件', connecting: '连接中', refreshing: '自动刷新', reconnecting: '重连中', 'health-checking': '健康检测', stopping: '停止中', error: '启动失败' };
    const tunnelStarting = ['checking', 'downloading', 'connecting', 'refreshing', 'health-checking'].includes(tunnel?.state);
    const tunnelRunning = tunnel?.state === 'running' && Boolean(tunnel?.url);
    const cfUrl = tunnelRunning ? tunnel.url : '';
    const meshRunning = mesh?.state === 'running';
    const meshIp = mesh?.virtualIp ? String(mesh.virtualIp).split('/')[0] : '';
    const meshStarting = mesh?.state === 'starting';
    const backendRunning = s.backend === 'running';
    const backendStarting = s.backend === 'starting';
    // EasyTier 地址由控制器按运行中主服务的协议与端口生成，必须是虚拟局域网内能访问 ZViewer 的地址；
    // 主服务未运行、只监听回环或还没分配虚拟 IP 时为空。
    const meshUrl = meshRunning && meshIp ? String(mesh?.accessUrl || '') : '';
    const cfDownloading = !cfComp.available && ['downloading', 'installing'].includes(cfComp.state);
    const etDownloading = !etComp.available && ['downloading', 'installing'].includes(etComp.state);
    const anyBusy = quick.active || quick.stopping || backendStarting || tunnelStarting || meshStarting || cfDownloading || etDownloading;
    const allReady = backendRunning && tunnelRunning && meshRunning && Boolean(meshUrl);
    const anythingRunning = backendRunning || tunnelRunning || meshRunning || tunnelStarting || meshStarting || Boolean(tunnel?.url);

    // 三行进度：每个子系统各自给出状态与一句原因，失败互不阻塞。
    const toneLabel = { ok: '完成', run: '进行中', error: '需处理', idle: '未开始' };
    const stepIcon = tone => tone === 'ok' ? 'check' : tone === 'error' ? 'info' : tone === 'run' ? 'refresh' : 'play';
    const step = (label, detail, tone) => `<div class="beginner-step ${tone}"><span class="beginner-step-dot ${tone}">${icon(stepIcon(tone))}</span><div class="beginner-step-body"><div class="beginner-step-head"><strong>${label}</strong><span class="beginner-step-tag ${tone}">${toneLabel[tone] || tone}</span></div><p>${esc(detail)}</p></div></div>`;

    let mainDetail = '未启动', mainTone = 'idle';
    if (backendRunning) { mainDetail = `已就绪 · ${scheme === 'https' ? 'HTTPS' : 'HTTP'} · 端口 ${port}`; mainTone = 'ok'; }
    else if (backendStarting) { mainDetail = '正在启动…'; mainTone = 'run'; }
    else if (s.backend === 'error') { mainDetail = '启动异常，请查看运行日志'; mainTone = 'error'; }

    let cfDetail = '未启动', cfTone = 'idle';
    if (tunnelRunning) {
      if (tunnel.health === 'checking') { cfDetail = '已获取地址，正在检测公网可达性…'; cfTone = 'run'; }
      else if (tunnel.health === 'degraded') { cfDetail = tunnel.message || '地址已获取，但公网暂不可达（不会自动重连）'; cfTone = 'error'; }
      else { cfDetail = `已连通 · ${Number(tunnel.latencyMs || 0)} ms`; cfTone = 'ok'; }
    } else if (cfDownloading) { cfDetail = `首次使用，正在下载组件 ${Number(cfComp.progress) || 0}%`; cfTone = 'run'; }
    else if (!cfComp.available && cfComp.state === 'error') { cfDetail = '组件下载失败，可重试'; cfTone = 'error'; }
    else if (tunnelStarting) { cfDetail = `${tunnelLabels[tunnel.state] || '启动中'}${Number(tunnel.refreshCount || 0) ? `（刷新 ${Number(tunnel.refreshCount)}/5）` : ''}…`; cfTone = 'run'; }
    else if (tunnel?.state === 'error') { cfDetail = '启动失败，可重试'; cfTone = 'error'; }
    else if (tunnel?.state === 'stopping') { cfDetail = '正在停止…'; cfTone = 'run'; }
    else if (!cfComp.available) { cfDetail = '首次使用时会自动下载组件'; cfTone = 'idle'; }

    let etDetail = '未启动', etTone = 'idle';
    if (meshRunning) { etDetail = meshIp ? `已入网 · ${meshIp}` : '已启动，等待分配虚拟地址'; etTone = 'ok'; }
    else if (etDownloading) { etDetail = `首次使用，正在下载组件 ${Number(etComp.progress) || 0}%`; etTone = 'run'; }
    else if (!etComp.available && etComp.state === 'error') { etDetail = '组件下载失败，可重试'; etTone = 'error'; }
    else if (meshStarting) { etDetail = '正在入网…'; etTone = 'run'; }
    else if (mesh?.state === 'error') { etDetail = '启动失败，可重试'; etTone = 'error'; }
    else if (mesh?.state === 'stopping') { etDetail = '正在停止…'; etTone = 'run'; }
    else if (!etComp.available) { etDetail = '首次使用时会自动下载组件'; etTone = 'idle'; }

    const problems = [];
    if (quick.error) problems.push(quick.error);
    else if (!anyBusy) {
      if (tunnel?.state === 'error' && tunnel.message) problems.push('Cloudflare：' + tunnel.message);
      if (mesh?.state === 'error' && mesh.message) problems.push('EasyTier：' + mesh.message);
      if (!cfComp.available && cfComp.state === 'error' && cfComp.message) problems.push('Cloudflare 组件：' + cfComp.message);
      if (!etComp.available && etComp.state === 'error' && etComp.message) problems.push('EasyTier 组件：' + etComp.message);
    }

    let headline = '点一下，朋友就能连进来';
    let subline = '不用先下载组件，也不用填网络名和密钥，程序会自动准备好一切。';
    if (allReady) {
      if (tunnel.health === 'degraded') {
        headline = 'Cloudflare 地址已生成，但公网暂不可达';
        subline = '地址已保留，不会自动重新连接；可稍后手动刷新隧道，或先使用 EasyTier 地址。';
      } else { headline = '已就绪，把地址发给朋友'; subline = ''; }
    }
    else if (anyBusy) { headline = quick.stopping ? '正在停止全部服务…' : '正在启动，请稍候…'; subline = quick.message || '首次使用会先下载组件，完成后自动继续。'; }
    else if (problems.length) { headline = '还有一步没完成'; subline = '可以再点一次重试，已经启动的部分不会重复启动。'; }

    let heroTone = 'idle', heroLabel = '准备就绪';
    if (quick.stopping) { heroTone = 'run'; heroLabel = '正在停止'; }
    else if (anyBusy) { heroTone = 'run'; heroLabel = '正在启动'; }
    else if (allReady && tunnel.health === 'degraded') { heroTone = 'warn'; heroLabel = '需要留意'; }
    else if (allReady) { heroTone = 'ok'; heroLabel = '全部就绪'; }
    else if (problems.length) { heroTone = 'warn'; heroLabel = '需要处理'; }
    let actionNote = '会自动启动主服务、Cloudflare 和 EasyTier；首次使用会先下载组件，完成后自动继续。';
    if (quick.stopping) actionNote = '正在停止主服务、Cloudflare 与 EasyTier，请稍候。';
    else if (anyBusy) actionNote = '启动过程中可以随时取消；已完成的步骤不会重复启动。';
    else if (allReady) actionNote = '';
    else if (problems.length) actionNote = '可以再点一次重试，已经启动的部分不会重复启动。';

    const busyLabel = quick.stopping ? '正在停止…' : ({ service: '正在启动主服务…', components: '正在下载组件…', mesh: '正在启动 EasyTier…', tunnel: '正在启动 Cloudflare…' })[quick.step] || '正在启动…';
    let actions = '';
    if (quick.stopping) {
      actions = `<button class="btn primary beginner-start" type="button" disabled>${icon('refresh')}正在停止全部服务…</button>`;
    } else if (anyBusy) {
      actions = `<button class="btn primary beginner-start beginner-spinning" type="button" disabled>${icon('refresh')}${esc(busyLabel)}</button><button class="btn beginner-stop" data-action="quick-stop">${icon('stop')}取消</button>`;
    } else if (allReady) {
      actions = `<button class="btn beginner-stop beginner-start" data-action="quick-stop">${icon('stop')}停止全部</button>`;
    } else if (anythingRunning) {
      actions = `${button('一键启动（Cloudflare + EasyTier）', 'quick-start', 'play', 'primary beginner-start')}${button('停止全部', 'quick-stop', 'stop', 'beginner-stop')}`;
    } else {
      actions = button('一键启动（Cloudflare + EasyTier）', 'quick-start', 'play', 'primary beginner-start');
    }

    const addressCard = (title, url, name, tone, note, ready, copyable = true, extra = '', hint = '', badge = '') => {
      const badgeHtml = badge || (ready
        ? (copyable ? `<span class="pill green"><i></i>可用</span>` : `<span class="pill orange"><i></i>需调整</span>`)
        : `<span class="pill"><i></i>待启动</span>`);
      return `<article class="beginner-address tone-${tone}"><div class="beginner-address-head"><span class="icon-box">${icon(name)}</span><div class="beginner-address-title"><strong>${title}</strong><p>${esc(note)}</p></div>${badgeHtml}</div>${ready
        ? `<div class="beginner-address-value"><code>${esc(url)}</code>${copyable ? `<button class="btn beginner-copy" data-copy="${esc(url)}">${icon('copy')}复制地址</button>` : ''}</div>${extra ? `<div class="beginner-address-extra">${extra}</div>` : ''}${hint}`
        : `<div class="beginner-address-value is-empty">${icon('link')}<span>启动后在这里显示</span></div>`}</article>`;
    };

    const cfNote = tunnelRunning
      ? (tunnel.health === 'checking' ? '已获取地址，正在检测公网可达性…' : tunnel.health === 'degraded' ? '公网暂不可达，地址已保留，不会自动重连。' : '朋友直接打开即可。')
      : 'Cloudflare 临时隧道，朋友直接打开。';
    let etNote = '虚拟局域网地址，国内访问更快。';
    if (meshUrl) etNote = `虚拟局域网内可直接访问 ZViewer${scheme === 'https' ? '（首次打开需信任本地证书）' : ''}。`;
    else if (meshRunning && meshIp && !backendRunning) etNote = '主服务启动后即可访问。';
    else if (meshRunning && meshIp && c.bindHost === '127.0.0.1') etNote = '主服务仅监听本机回环，虚拟局域网无法访问。';
    else if (meshRunning) etNote = '等待分配虚拟地址。';
    // 一键入网参数：给装了 ZViewer CLI 的观众，复制后粘贴到 CLI 的 EasyTier 页面即可加入同一虚拟网络。
    const etJoinButton = meshUrl ? `<button class="btn" data-action="mesh-cli-invite">${icon('terminal')}复制入网参数</button>` : '';
    const etJoinHint = meshUrl ? `<p class="beginner-address-hint">${icon('info')}<span>观众下载 ZViewer CLI 后，复制「入网参数」并粘贴到 CLI 的 EasyTier 页面，即可一键加入虚拟局域网（此方式需使用 CLI）。</span></p>` : '';
    // 提取码：入网就绪且分享服务已配置后由桌面端发布，观众在 CLI 主界面输入即可自动入网。
    const shareCode = state.server?.easyShare?.code ? String(state.server.easyShare.code) : '';
    const shareLink = state.server?.easyShare?.link || '';
    const etShareHint = shareCode ? `<p class="beginner-address-hint">${icon('link')}<span>观众在 ZViewer CLI 主界面输入提取码即可自动入网；分享链接：<code>${esc(shareLink || shareCode)}</code></span></p>` : '';
    const etExtra = `${shareCode ? `<span class="beginner-easyshare"><span>提取码</span><code>${esc(shareCode)}</code><button class="btn beginner-copy" data-copy="${esc(shareCode)}">${icon('copy')}复制提取码</button><button class="btn beginner-copy" data-copy="${esc(shareLink || shareCode)}">${icon('link')}复制链接</button></span>` : ''}${etJoinButton}`;
    const etCertHint = meshUrl && scheme === 'https'
      ? `<p class="beginner-address-hint">${icon('lock')}<span>使用本机自签 HTTPS 证书：朋友首次用浏览器打开会提示「不受信任」，点「高级 → 继续前往」即可访问。</span></p>`
      : '';

    // IPv6：只有探测到公网 IPv6 才渲染这一块；探测中或没有时整块不出现。
    const v6 = state.ipv6;
    const v6Ok = Boolean(v6?.ok && v6.address);
    const v6Url = v6Ok ? `${scheme}://[${v6.address}]:${port}/` : '';
    const v6Usable = v6Ok && backendRunning && c.bindHost === '::';
    const v6Card = v6Ok
      ? addressCard('IPv6 地址', v6Url, 'globe', 'globe', v6Usable ? '运营商已下发公网 IPv6，可直接访问。' : c.bindHost !== '::' ? '当前监听范围不包含 IPv6，需在应用设置改为「所有地址」。' : '主服务运行后即可访问。', true, v6Usable)
      : '';

    const tones = [mainTone, cfTone, etTone];
    const doneCount = tones.filter(t => t === 'ok').length;
    const segments = tones.map(t => `<span class="beginner-progress-seg ${t}"></span>`).join('');
    const progressPill = quick.stopping || anyBusy ? ['beginner-run', '进行中']
      : allReady && tunnel.health === 'degraded' ? ['orange', '部分可用']
      : allReady ? ['green', '已就绪']
      : problems.length ? ['orange', '需要处理'] : ['', '待启动'];
    const cfBadge = tunnelRunning && tunnel.health === 'degraded' ? `<span class="pill orange"><i></i>暂不可达</span>`
      : tunnelRunning && tunnel.health === 'checking' ? `<span class="pill beginner-run"><i></i>检测中</span>` : '';

    return heading('一键启动', '点一下，自动启动服务、Cloudflare 和 EasyTier。') +
      `<section class="panel beginner-hero ${heroTone}"><div class="beginner-hero-copy"><span class="beginner-badge ${heroTone}"><i></i>${heroLabel}</span><h2>${esc(headline)}</h2>${subline ? `<p>${esc(subline)}</p>` : ''}</div><div class="beginner-hero-side"><div class="beginner-start-actions">${actions}</div>${actionNote ? `<p class="beginner-action-note">${esc(actionNote)}</p>` : ''}</div>${problems.length ? `<div class="beginner-error" role="alert">${icon('info')}<span>${esc(problems.join('；'))}</span></div>` : ''}</section>` +
      `<div class="beginner-grid"><section class="panel"><div class="panel-heading"><div class="beginner-panel-title"><h2>启动进度</h2><span class="beginner-progress-count">${doneCount}/3</span></div><span class="pill ${progressPill[0]}"><i></i>${progressPill[1]}</span></div><div class="beginner-progress">${segments}</div><div class="beginner-steps">${step('主服务', mainDetail, mainTone)}${step('Cloudflare', cfDetail, cfTone)}${step('EasyTier', etDetail, etTone)}</div></section>` +
      `<section class="panel"><div class="panel-heading"><h2>发给朋友的地址</h2><span class="pill">复制即用</span></div><div class="beginner-addresses">${addressCard('Cloudflare 地址', cfUrl, 'cloud', 'cloud', cfNote, Boolean(cfUrl), true, '', '', cfBadge)}${addressCard('EasyTier 地址', meshUrl, 'mesh', 'mesh', etNote, Boolean(meshUrl), true, etExtra, etJoinHint + etShareHint + etCertHint)}${v6Card}</div><p class="beginner-friend-note">${icon('info')}把 Cloudflare 地址发给朋友，直接打开即可；朋友使用带 CLI 的客户端时，会自动优先走 EasyTier 地址，国内速度更快。</p></section></div>`;
  }
  function frpCode() {
    const f = state.frp, c = state.config;
    const header = 'auth.method = "token"\nauth.token = "{{ .Envs.FRP_TOKEN }}"';
    const proxy = (name, type, local, remote) => `\n[[proxies]]\nname = "zviewer-${name}"\ntype = "${type}"\nlocalIP = "127.0.0.1"\nlocalPort = ${local}\nremotePort = ${Number(remote)}\n`;
    return `serverAddr = ${JSON.stringify(f.host || 'YOUR_VPS_IP')}\nserverPort = ${Number(f.port) || 7000}\n${header}\ntransport.tls.enable = true\n${proxy('backend','tcp',c.port,f.webPort)}${f.voice ? proxy('voice','udp',c.port,f.voicePort) : ''}${f.rtmp ? proxy('rtmp','tcp',c.rtmpPort,f.rtmpPort) : ''}${f.tcp ? proxy('voice-tcp','tcp',c.livekitTcpPort || 3337,f.tcpPort) : ''}`;
  }
  // FRP 有两种配置来源：表单生成配置，或直接粘贴、导入整份 frpc 配置文件。
  function frpMode() { return (state.config?.frp?.mode || state.frp.mode) === 'config' ? 'config' : 'form'; }
  let frpConfigPending = false;
  // 自定义配置在页面打开时读一次；读到后重绘，编辑框就不会闪成空白。
  function ensureFrpConfig() {
    if (state.frpConfig || frpConfigPending) return;
    frpConfigPending = true;
    window.zviewerDesktop.command('frp-config', {})
      .then(data => { state.frpConfig = data; if (state.page === 'frp') ui.render(); })
      .catch(error => ui.toast(String(error?.message || error).replace(/^.*Error: /, '')))
      .finally(() => { frpConfigPending = false; });
  }
  function editorContent() { return state.frpConfigDraft ?? state.frpConfig?.content ?? ''; }
  async function saveFrpConfig() {
    const content = editorContent();
    if (!content.trim()) { state.frpConfigError = '请先粘贴或导入 frpc 配置文件'; ui.render(); throw new Error('请先粘贴或导入 frpc 配置文件'); }
    const token = $('#frp-token')?.value || '';
    const result = await command('frp-config-save', { content, format: state.frpConfig?.format || 'toml', token: token || undefined });
    state.frpConfig = { content: result.content, path: result.path, format: result.format };
    state.frpConfigDraft = null; state.frpConfigError = '';
    return result;
  }
  async function setFrpMode(mode) {
    if (frpMode() === mode) return;
    if (mode === 'config') ensureFrpConfig();
    await command('save', { config: { frp: { mode } } });
    ui.render();
  }
  function frpFormPanel(connected, missing) {
    const c = state.frp, cfg = state.config;
    function row(title, field, type, local, remote, checked, fixed = false) { return `<div class="mapping"><label><input class="checkbox" type="checkbox" data-frp-check="${field}" ${checked ? 'checked' : ''} ${fixed ? 'disabled' : ''}>${title}</label><span class="proto">${type}</span><code>${esc(local)}</code><span class="muted">→</span><input aria-label="${title}远端端口" type="number" min="1" max="65535" data-frp-field="${remote}" value="${esc(c[remote])}"></div>`; }
    return `<div class="form-layout"><section class="panel"><div class="panel-heading"><div class="panel-heading-title"><span class="icon-box">${icon('cloud')}</span><h2>FRP 服务器</h2></div><small>frps 节点</small></div>
      <div class="form-row"><label class="field"><span>服务器地址 <small>VPS 或服务商</small></span><input id="frp-host" data-frp-field="host" value="${esc(c.host)}" placeholder="例如 frp.example.com" autocomplete="off" maxlength="253"></label><label class="field"><span>控制端口</span><input data-frp-field="port" aria-label="FRP 控制端口" type="number" value="${esc(c.port)}" min="1" max="65535"></label></div>
      <label class="field"><span>认证密钥 <small>加密保存</small></span><input id="frp-token" type="password" placeholder="${state.server.tokenSaved ? '已保存，留空沿用' : '与 VPS 上的 frps 保持一致'}" autocomplete="off"></label>
      <span class="field-note">密钥经 Windows 加密保存，配置里用 {{ .Envs.FRP_TOKEN }} 读取。</span>
      <label class="field"><span>语音公布地址 <small>可留空</small></span><input data-frp-field="advertiseIp" value="${esc(c.advertiseIp || '')}" placeholder="VPS 公网 IPv4"></label>
      <div class="panel-line"></div>
      <div class="panel-heading no-margin"><h2>端口映射</h2><small>本地 → 公网 VPS</small></div>
      <div class="mapping mapping-head"><span>服务</span><span>协议</span><span>本地</span><span></span><span>远端</span></div>
      ${row('网页服务', 'web', 'TCP', cfg.port, 'webPort', true, true)}${row('UDP 语音', 'voice', 'UDP', cfg.port, 'voicePort', c.voice)}${row('RTMP 推流', 'rtmp', 'TCP', cfg.rtmpPort, 'rtmpPort', c.rtmp)}${row('TCP 语音', 'tcp', 'TCP', cfg.livekitTcpPort || 3337, 'tcpPort', c.tcp)}
      <div class="help-card"><strong>语音需单独放行</strong><p>媒体 UDP 跟随网页端口 ${esc(cfg.port)}，媒体 TCP 使用 ${esc(cfg.livekitTcpPort || 3337)}，请在 VPS 放行对应端口。</p></div>
      <div class="validation" id="frp-error" role="alert"></div>
      <div class="form-actions">${button('保存配置', 'save-frp', 'check')}${missing ? button('先下载 frpc 组件', 'frp-install', 'download', 'primary') : button(connected ? '断开 FRP' : '连接 FRP', 'toggle-frp', 'network', 'primary')}</div></section>
      <section><div class="panel"><div class="panel-heading"><h2>配置预览</h2><span class="tag-caption">frpc.toml · 自动生成</span></div><pre class="codebox" id="frp-code">${esc(frpCode())}</pre><div class="code-footer"><span>凭据使用环境变量占位</span><span class="code-links"><button class="text-button" data-action="export-frp">${icon('download')}导出</button><button class="text-button" data-action="copy-frp">${icon('copy')}复制</button></span></div><div class="path-flow"><div class="flow-item">${icon('globe')}外网设备</div><span>→</span><div class="flow-item">${icon('cloud')}VPS / frps</div><span>→</span><div class="flow-item">${icon('monitor')}本机 / frpc</div></div></div></section></div>`;
  }
  function frpFilePanel(connected, missing) {
    const conf = state.frpConfig, format = (conf?.format || 'toml').toUpperCase();
    const placeholder = ['serverAddr = &quot;frp.example.com&quot;', 'serverPort = 7000', 'auth.token = &quot;你的密钥&quot;', '', '[[proxies]]', 'name = &quot;zviewer-web&quot;', 'type = &quot;tcp&quot;', 'localIP = &quot;127.0.0.1&quot;', 'localPort = 3333', 'remotePort = 13333'].join('&#10;');
    return `<div class="form-layout"><section class="panel"><div class="panel-heading"><div class="panel-heading-title"><span class="icon-box">${icon('terminal')}</span><h2>frpc 配置文件</h2></div><small>${format} · 原样运行</small></div>
      <p class="wizard-copy">粘贴服务商或自建服务器给的完整配置，或从磁盘导入，保存后直接连接。</p>
      <label class="field"><span>认证密钥 <small>配置引用 FRP_TOKEN 时填写</small></span><input id="frp-token" type="password" placeholder="${state.server.tokenSaved ? '已保存，留空沿用' : '写入 FRP_TOKEN 环境变量'}" autocomplete="off"></label>
      <textarea class="codebox config-editor" id="frp-config-editor" spellcheck="false" autocomplete="off" aria-label="frpc 配置文件内容" placeholder="${placeholder}">${esc(editorContent())}</textarea>
      <div class="code-footer"><span>${conf?.path ? '保存位置 ' + esc(conf.path) : '尚未保存'}</span><span>${esc(format)}</span></div>
      <div class="validation" id="frp-error" role="alert">${esc(state.frpConfigError || '')}</div>
      <div class="form-actions">${button('导入文件', 'frp-import', 'folder')}${button('按图形配置填充', 'frp-generate', 'refresh')}${button('保存', 'frp-save', 'check')}${missing ? button('先下载 frpc 组件', 'frp-install', 'download', 'primary') : button(connected ? '断开 FRP' : '保存并连接', 'frp-connect', 'network', 'primary')}</div></section>
      <aside class="panel"><div class="panel-heading"><h2>使用说明</h2></div>
        <div class="check-item">${icon('terminal')}<div><strong>直接粘贴</strong><br>整份 frpc 配置照抄即可，密钥可以写在配置里。</div></div>
        <div class="check-item">${icon('folder')}<div><strong>导入文件</strong><br>支持 TOML、YAML、JSON，按扩展名识别格式。</div></div>
        <div class="check-item">${icon('shield')}<div><strong>密钥</strong><br>配置里写 {{ .Envs.FRP_TOKEN }} 时，用上方密钥注入环境变量。</div></div>
        <div class="panel-line"></div>
        <p class="field-note">连接前会用 frpc 校验配置，校验不通过时原因显示在编辑框下方；已连接时改完要断开再连才生效。</p>
      </aside></div>`;
  }
  // frpc 是按需下载的组件：缺了就先给下载入口，与 cloudflared / EasyTier 一致。
  function frpComponent() {
    return state.server?.components?.frpc || { available: state.server?.frpcAvailable !== false, state: 'idle', progress: 0, message: '' };
  }
  function frpComponentCard(component) {
    if (component.available !== false) return '';
    const busy = ['downloading', 'installing'].includes(component.state);
    const installButton = busy
      ? `<button class="btn primary" type="button" disabled>${icon('download')}${component.state === 'installing' ? '正在安装…' : `正在下载 ${Number(component.progress) || 0}%`}</button>`
      : button('下载 frpc 组件', 'frp-install', 'download', 'primary');
    return `<div class="help-card"><strong>FRP 组件未下载</strong><p>首次使用 FRP 需要下载 frpc 客户端（约 14 MB），装好后就保存在运行包里，之后不再重复下载。VPS 上的 frps 服务端仍需自己部署。</p><div class="live-toolbar">${installButton}</div>${component.message ? `<p class="field-note">${esc(component.message)}</p>` : ''}</div>`;
  }
  function frp() {
    const mode = frpMode(), connected = ['connecting', 'registered'].includes(state.server.frp);
    const component = frpComponent(), missing = component.available === false;
    if (mode === 'config') ensureFrpConfig();
    const tabs = `<div class="tabs frp-mode"><button data-frp-mode="form" class="${mode === 'form' ? 'active' : ''}">图形配置</button><button data-frp-mode="config" class="${mode === 'config' ? 'active' : ''}">配置文件</button></div>`;
    return heading('FRP 穿透', '把本机端口转发到公网服务器。', `${tutorial('frp')}${pill(state.server.frp)}`) + tabs + frpComponentCard(component) + (mode === 'config' ? frpFilePanel(connected, missing) : frpFormPanel(connected, missing));
  }
  function cert() {
    const s = state.server.certificate, c = state.config;
    const v6 = state.ipv6;
    const v6Url = v6?.ok ? `https://[${v6.address}]:${esc(c.port)}/admin` : '';
    const v6Block = `<div class="panel-heading"><div class="panel-heading-title"><span class="icon-box">${icon('globe')}</span><h2>本机 IPv6</h2></div><span class="pill ${v6?.ok ? 'green' : ''}"><i></i>${v6?.ok ? '已探测' : '未探测'}</span></div><p class="wizard-copy">按本机 IPv6 地址签发证书，供 IPv6 直连访问。</p><div class="dns-example">${v6Url || '尚未探测到 IPv6'}</div>${c.bindHost === '::' ? '' : notice('监听范围是「' + (c.bindHost === '0.0.0.0' ? '局域网 IPv4' : '仅本机') + '」，其他设备无法经 IPv6 访问；需在设置里改为「所有地址 · IPv4 + IPv6」。')}<div class="live-toolbar">${button(v6?.ok ? '重新探测 IPv6' : '探测本机 IPv6', 'probe-ipv6', 'globe')}${v6?.ok ? button('按 IPv6 签发并启用 HTTPS', 'ipv6-cert', 'lock', 'primary') : ''}</div>`;
    return heading('证书与域名', '签发 IPv6 或本机证书并启用 HTTPS。', tutorial('cert')) +
      `<div class="form-layout"><section class="panel">${v6Block}<div class="panel-line"></div><div class="panel-heading"><h2>本机 localhost</h2>${pill(s.valid ? 'running' : 'stopped')}</div><p class="wizard-copy">为 localhost 与局域网地址签发证书并启用 HTTPS。</p><div class="dns-example">https://localhost:${esc(c.port)}/admin</div><div class="live-toolbar">${button('签发并启用 HTTPS','local-cert','lock','primary')}${current().https ? button('以 HTTP 方式启动','start-http','globe') : ''}${s.exists || s.valid ? button('打开管理页面','open-manager','external') : ''}</div></section><aside class="panel"><div class="certificate">${icon('shield')}<div class="eyebrow">证书预览</div><h3>${esc(s.exists ? c.domain : 'localhost')}</h3><p>${s.valid ? `有效期至 ${esc(s.validTo)}` : '尚未签发证书'}<br>${s.exists ? '本机自签 · 浏览器首次访问需确认警告' : '尚未生成'}</p></div><div class="meta-list"><div class="meta-line"><span>监听端口</span><span>${esc(c.port)}</span></div><div class="meta-line"><span>HTTPS 配置</span><span>${c.https ? '已启用' : '未启用'}</span></div><div class="meta-line"><span>证书 SAN</span><span>${esc(s.san || 'localhost / 127.0.0.1 / ::1')}</span></div></div></aside></div>`;
  }
  function serviceValues() {
    return {
      port: $('#service-port').value,
      rtmpPort: $('#rtmp-port').value,
      flvPort: $('#flv-port').value,
      bindHost: $('#bind-host').value,
      https: $('#service-https').getAttribute('aria-checked') === 'true',
      livekitTcpPort: $('#livekit-tcp-port').value
    };
  }
  // 网页控制台卡片：只展示本机回环访问地址、监听地址与账号状态。
  // 桌面模式没有这张卡片（渲染入口处按 state.info.web 分支），因此不会影响现有布局。
  function webAccessPanel() {
    const web = state.info?.web === true;
    const gui = state.info?.webgui || {};
    const urls = Array.isArray(gui.urls) ? gui.urls.filter(Boolean) : [];
    const port = gui.port || '';
    // available === false 表示「服务没在监听」：这时不能只凭配置里的端口显示「端口 3332」，
    // 那会让人以为这个端口被占用了。区分「启动中」与「失败」两种状态。
    const available = gui.available !== false;
    const statusPill = available
      ? '<span class="pill">端口 ' + esc(port) + '</span>'
      : gui.starting
        ? '<span class="pill"><i></i>启动中</span>'
        : '<span class="pill"><i></i>未启动</span>';
    // 服务端给的 bind 已经是 "host:port"（net.JoinHostPort），不要再拼端口。
    const bind = gui.bind || '';
    const isLoopbackURL = url => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:\/]|$)/i.test(url);
    // 卡片只保留本机回环地址（127.0.0.1:端口），不再列出局域网地址。
    const localURL = urls.find(isLoopbackURL) || '';
    // 地址后面带「复制链接」：桌面端可以把网页控制台地址拷到别的浏览器。
    const rows = localURL ? '<div class="web-access-row"><a class="web-access-url" href="' + esc(localURL) + '" data-external="' + esc(localURL) + '"><span>' + esc(localURL) + '</span><span class="web-access-tag">本机</span></a><button class="text-button" data-copy="' + esc(localURL) + '">' + icon('copy') + '复制</button></div>' : '';
    const list = localURL
      ? '<div class="web-access-list">' + rows + '</div>'
      : '<span class="field-note">' + (
          available
            ? '还没有可访问地址：请确认「网页与信令监听范围」不是仅回环，改完保存并重启服务。'
            : gui.starting
              ? '网页控制台正在启动，稍后会自动刷新。'
              : '网页控制台未启动：' + esc(gui.error || '端口可能被占用或服务初始化失败，详见「运行日志」。')
        ) + '</span>';
    const localOnly = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(bind);
    // 登录账号来自后端数据库：databaseReady=false 说明库还没初始化，走 root/root 兜底。
    const accountPill = gui.databaseReady === false
      ? '<span class="pill"><i></i>未初始化 · root/root</span>'
      : '<span class="pill green"><i></i>超管账号</span>';
    const title = '网页控制台';
    const authURL = urls[0] ? urls[0].replace(/\/+$/, '') + '/web/auth.html' : '';
    const authButton = web
      ? '<a class="btn" href="/web/auth.html" target="_blank" rel="noopener">' + icon('lock') + '账号与访问</a>'
      : (authURL ? '<button class="btn" data-external="' + esc(authURL) + '">' + icon('lock') + '账号与访问</button>' : '');
    const note = web
      ? '<p class="field-note">登录使用 ZViewer 超级管理员账号，密码在 ZViewer 后台的「个人设置」里修改。</p>'
      : '<p class="field-note">在其它设备打开上面的链接，用 ZViewer 超级管理员账号登录即可控制本机。</p>';
    return `<div class="panel web-access"><div class="panel-heading"><div class="panel-heading-title"><span class="icon-box">${icon('globe')}</span><h2>${title}</h2></div>${statusPill}</div>
      ${list}
      <div class="meta-list"><div class="meta-line"><span>监听地址</span><span>${esc(bind || '—')}</span></div><div class="meta-line"><span>登录账号</span>${accountPill}</div></div>
      ${note}
      ${localOnly ? '<p class="field-note">当前仅本机可访问；如需局域网打开，请把监听范围改为「局域网 IPv4」或「所有地址」。</p>' : ''}
      <div class="live-toolbar">${authButton}</div></div>`;
  }
  function settings() {
    const c = { ...state.config, ...serviceDraft };
    function field(id, label, value) { return `<label class="field"><span>${label}</span><input id="${id}" type="number" min="1" max="65535" value="${esc(value)}"></label>`; }
    function toggle(key, label, help) { return `<div class="switch-row"><div><strong>${label}</strong>${help ? `<p>${help}</p>` : ''}</div><button class="switch" role="switch" aria-label="${label}" aria-checked="${state.config[key]}" data-live-pref="${key}"></button></div>`; }
    // 网页端没有托盘/原生窗口，相关开关与文案都要收敛（见下方 web 分支）。
    const web = state.info?.web === true;
    return heading('应用设置', web ? '监听端口、登录账号与启动行为。' : '监听端口、托盘与启动行为。') +
      `<div class="settings-grid">${webAccessPanel()}<section><div class="panel network-settings"><div class="panel-heading"><h2>监听端口与网络</h2><span class="pill">保存后下次启动生效</span></div>
        <div class="settings-form">
          <div class="form-row triple">${field('service-port','网页 / 管理页面',c.port)}${field('rtmp-port','RTMP 推流',c.rtmpPort)}${field('flv-port','HTTP-FLV',c.flvPort)}</div>
          <label class="field"><span>网页与信令监听范围</span><select id="bind-host"><option value="127.0.0.1" ${c.bindHost === '127.0.0.1' ? 'selected' : ''}>仅本机 · 127.0.0.1</option><option value="0.0.0.0" ${c.bindHost === '0.0.0.0' ? 'selected' : ''}>局域网 IPv4 · 0.0.0.0</option><option value="::" ${c.bindHost === '::' ? 'selected' : ''}>所有地址 · IPv4 + IPv6</option></select></label>
          <div class="switch-row service-https-row"><div><strong id="service-https-title">使用 HTTPS</strong><p id="service-https-help">首次启用时自动签发本机证书。</p></div><button type="button" class="switch" id="service-https" role="switch" aria-labelledby="service-https-title" aria-describedby="service-https-help" aria-checked="${Boolean(c.https)}"></button></div>
          <div class="livekit-settings"><div class="settings-subheading"><h3>语音与共享媒体端口</h3></div>
            <div class="form-row triple"><div class="field udp-follow-field"><span>媒体 UDP</span><output id="livekit-udp-port" for="service-port">${esc(c.port)}</output></div>${field('livekit-tcp-port','媒体 TCP',c.livekitTcpPort ?? 3337)}</div>
          </div>
          <div class="form-actions">${button('保存配置','save-service','check','primary')}${state.server.pid ? button('重启使配置生效','restart','refresh') : ''}</div>
        </div>
      </div><div class="panel section-title"><div><h2>${web ? '启动行为' : '窗口与系统托盘'}</h2>${web ? '' : toggle('launchAtLogin','登录 Windows 后自动启动控制台','')}${toggle('autoStart','打开控制台时自动启动服务','')}</div></div>${web ? '' : ui.backdropPanel()}</section>
      <aside class="panel"><div class="about-mark"><img src="app-icon.png" alt="ZViewer"><div><h2>ZViewer</h2><p>${web ? 'WEB GUI' : 'WINDOWS DESKTOP'}</p></div></div><div class="version">${esc(state.info.version)} <small>LOCAL BUILD</small></div><p class="settings-description">${web ? '配置保存在服务器数据目录，密钥加密保存。' : '配置保存在当前用户目录，FRP 密钥加密保存。'}</p><div class="panel-line"></div><div class="subheading">当前运行包</div><p class="runtime-path">${esc(state.server.root)}</p><div class="file-check"><span>后端</span><span>${state.info.runtime.backend ? '已检测到' : '缺失'}</span></div><div class="file-check"><span>FRP 客户端 0.71.1</span><span>${state.server.components?.frpc?.available ? '已下载' : '按需下载'}</span></div><div class="file-check"><span>ZViewerCLI</span><span>${state.server.cli?.available ? '已检测到' : '缺失'}</span></div><div class="file-check"><span>Cloudflare 组件</span><span>${state.server.components?.cloudflared?.available ? '已下载' : '按需下载'}</span></div><div class="file-check"><span>EasyTier 组件</span><span>${state.server.components?.easytier?.available ? '已下载' : '按需下载'}</span></div><div class="live-toolbar">${web ? '' : button('配置文件夹','open-data','folder')}${web ? '' : button('托盘菜单','tray-preview','tray')}</div></aside></div>`;
  }
  function logs() {
    return ui.preview.logs()
      .replace('演示数据','最多 5000 条')
      .replace('>INFO</option>','>INFO</option><option value="ERROR">ERROR</option>');
  }
  function cliViewKey(snapshot) { const c = snapshot?.active || snapshot?.config; return JSON.stringify([snapshot?.cli, snapshot?.webUrl, c?.port, c?.https, snapshot?.config?.cli?.user]); }
  function validatedCliUrl(value) {
    if (typeof value !== 'string' || value.length > 4096) throw new Error('无效的本机 CLI 设置地址');
    const url = new URL(value), port = Number(url.port || 80);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.hash || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CLI 设置仅允许本机 HTTP 地址');
    url.searchParams.set('desktop', '1');
    return url.href;
  }
  function syncCliEmbed(snapshot) {
    if (!state.cliEmbedUrl) return false;
    const previous = state.cliEmbedUrl;
    if (!['starting', 'running'].includes(snapshot.cli?.state)) state.cliEmbedUrl = '';
    else {
      // The iframe origin comes from cli-open; these query values come only from native state.
      const url = new URL(previous), c = snapshot.active || snapshot.config;
      const backend = snapshot.webUrl || `${c.https ? 'https' : 'http'}://localhost:${c.port}/`;
      url.searchParams.set('server', backend);
      const user = snapshot.config?.cli?.user || '';
      if (user) url.searchParams.set('user', user); else url.searchParams.delete('user');
      state.cliEmbedUrl = validatedCliUrl(url.href);
    }
    return previous !== state.cliEmbedUrl;
  }
  function sync(snapshot, initial = false) {
    const cliBefore = cliViewKey(state.server), tunnelBefore = tunnelKey(state.server), entryBefore = entryKey(state.server), beginnerBefore = beginnerKey(state.server);
    const embedChanged = syncCliEmbed(snapshot);
    const becameRunning = snapshot.backend === 'running' && previousBackend !== 'running';
    previousBackend = snapshot.backend;
    state.server = snapshot; state.events = snapshot.events; state.info.runtime = snapshot.runtime;
    // 后端刚进入运行态：让内嵌网页端重新换一次登录票据（首次失败/重启后旧票据失效）。
    if (becameRunning) window.dispatchEvent(new Event('zviewer-backend-running'));
    // 网页端（3332）的可用地址/端口随启动与重启变化，必须跟着快照走；
    // 只更新 runtime 会让卡片永远停在打开窗口那一瞬的状态。
    if (snapshot.webgui) state.info.webgui = snapshot.webgui;
    // 配置随快照更新，端口或 HTTPS 改变后连接方式页不会残留旧地址。
    state.config = structuredClone(snapshot.config);
    if (initial) state.frp = structuredClone(snapshot.config.frp);
    if (initial || state.page === 'overview' || state.page === 'web' || state.page === 'cli' && (embedChanged || cliBefore !== cliViewKey(snapshot)) || state.page === 'connect' && (tunnelBefore !== tunnelKey(snapshot) || entryBefore !== entryKey(snapshot)) || state.page === 'beginner' && beginnerBefore !== beginnerKey(snapshot) || state.page === 'mesh') ui.render();
    else if (state.page === 'logs' && !state.paused) ui.refreshLogs();
    else if (state.page === 'connect' || state.page === 'cert' || state.page === 'beginner') ensureIPv6();
    ui.preview.syncUpdate(snapshot);
    ui.syncWorkspace?.();
    $('#footer-status').textContent = snapshot.backend === 'running' ? `本地服务运行中 · ${current().port}` : `本地服务 · ${labels[snapshot.backend]}`;
    // 实时快照总会给出状态文案，状态点随之恢复显示（app.js 在无文案时会隐藏它）。
    const statusDot = document.querySelector('.statusbar .status-dot');
    if (statusDot) statusDot.style.display = '';
  }
  function tunnelKey(snapshot) { const t = snapshot?.tunnel; const c = snapshot?.components?.cloudflared; return t ? `${t.available}|${t.state}|${t.url}|${t.message}|${t.errorCode}|${snapshot.config?.cloudflaredSource}|${c?.available}|${c?.state}|${c?.progress}|${c?.message}` : ''; }
  // 外部访问地址由主服务端口与 HTTPS 决定，两者变化都要重绘入口卡片；
  // 组网卡片的地址还会随入网状态与虚拟 IP 变化。
  function entryKey(snapshot) { const c = snapshot?.active || snapshot?.config || {}; const f = snapshot?.frp || ''; return `${c.port}|${c.https}|${snapshot?.mesh?.state}|${snapshot?.mesh?.virtualIp}|${snapshot?.mesh?.accessUrl}|${f}`; }
  // 小白启动页只关心这些字段：编排进度、隧道/组网状态、组件下载进度与监听配置。
  function beginnerKey(snapshot) {
    const q = snapshot?.quickStart || {}, t = snapshot?.tunnel || {}, m = snapshot?.mesh || {}, comp = snapshot?.components || {}, c = snapshot?.active || snapshot?.config || {};
    return JSON.stringify([snapshot?.backend, q.active, q.stopping, q.step, q.message, q.error, t.state, t.url, t.health, t.message, t.latencyMs, t.refreshCount, m.state, m.virtualIp, m.accessUrl, m.message, comp.cloudflared?.available, comp.cloudflared?.state, comp.cloudflared?.progress, comp.cloudflared?.message, comp.easytier?.available, comp.easytier?.state, comp.easytier?.progress, comp.easytier?.message, c.port, c.https, c.bindHost, snapshot?.easyShare?.code, snapshot?.easyShare?.status, snapshot?.easyShare?.link, snapshot?.easyShare?.error]);
  }
  // 首次进入“连接方式”“证书与域名”或“小白启动”页时探测公网 IPv6；
  // 结果缓存在 state.ipv6，手动刷新时重新探测。小白启动只在 ok 时渲染 IPv6 地址块。
  function ensureIPv6() {
    if (state.ipv6 !== null || ipv6Pending || ipv6Tried) return;
    if (!['connect', 'cert', 'beginner'].includes(state.page)) return;
    ipv6Pending = true; ipv6Tried = true;
    window.zviewerDesktop.command('probe-ipv6', {})
      .then(report => { state.ipv6 = report; if (['connect', 'cert', 'beginner'].includes(state.page)) ui.render(); })
      .catch(error => ui.toast(error.message.replace(/^.*Error: /, '')))
      .finally(() => { ipv6Pending = false; });
  }
  // 进入「网页端」页时确保后端在跑：默认不自动启动服务时，iframe 直接去连
  // 只会看到连接失败/自签证书错误页；这里顺手拉起，界面也能看到真实启动进度。
  function ensureWebBackend() {
    if (!state.live || state.page !== 'web') return;
    if (!state.server || ['running', 'starting', 'stopping'].includes(state.server.backend)) return;
    if (webEnsurePending || busy) return;
    webEnsurePending = true;
    command('open-web').catch(error => ui.toast(error.message.replace(/^.*Error: /, ''))).finally(() => { webEnsurePending = false; });
  }
  async function command(action, payload) {
    if (busy) { ui.toast('正在处理上一项操作，请稍后'); return; }
    busy = true; document.body.classList.add('live-busy');
    try {
      const result = await window.zviewerDesktop.command(action, payload);
      const snapshot = await window.zviewerDesktop.info(); sync(snapshot, true);
      return result;
    } finally { busy = false; document.body.classList.remove('live-busy'); if (action !== 'cli-open') setTimeout(ensureCliEmbed, 0); }
  }
  function ensureCliEmbed() {
    if (cliEmbedPending || busy || state.page !== 'cli' || state.server?.cli?.state !== 'running' || state.cliEmbedUrl) return;
    cliEmbedPending = true;
    act('cli-open').catch(error => ui.toast(error.message.replace(/^.*Error: /, ''))).finally(() => { cliEmbedPending = false; });
  }
  window.addEventListener('zviewer-cli-visible', () => setTimeout(ensureCliEmbed, 0));
  async function act(action) {
    if (action === 'toggle-run') {
      const s = state.server;
      // 容器里停后端会连带结束 PID 1，restart policy 又把它拉回来；这里把
      // 「停止」的意图翻译成「重启」——用户点它的目的通常是让新配置生效。
      if (s?.pid && s.backendSource === 'external' && s.container) {
        await command('restart');
        ui.toast('已请求重启后端，容器入口会重新拉起');
        return;
      }
      await command(s.pid ? 'stop' : 'start');
      ui.toast(state.server.backend === 'running' ? '服务已启动' : '服务已停止');
    }
    else if (action === 'restart') { await command('restart'); ui.toast('服务已使用保存的配置重启'); }
    else if (action === 'open-manager') await command('open-manager');
    else if (action === 'open-web') await command('open-web');
    else if (action === 'cli-start' || action === 'cli-open') {
      const result = await command('cli-open');
      if (result?.url) { state.cliEmbedUrl = validatedCliUrl(result.url); ui.render(); if (action === 'cli-start') ui.toast('高画质代理已启动，可在右侧完成配置'); }
    }
    else if (action === 'cli-stop') { await command('cli-stop'); ui.toast('高画质代理已停止'); }
    else if (action === 'cli-save') { await command('cli-save', cliValues()); state.cliDraft = null; ui.render(); ui.toast('代理配置已保存，内置设置会自动带入后端地址'); }
    else if (action === 'local-cert') {
      await command('https',{domain:'localhost',ip:''}); ui.render(); ui.toast('HTTPS 已就绪，打开管理页面时在证书提示中选择继续访问');
    } else if (action === 'start-http') {
      // 证书保留，只把服务协议切回 HTTP；随时可以再签发/启用 HTTPS。
      await command('start-http');
      ui.render();
      ui.toast('已改为 HTTP 启动，证书保留，可随时切回 HTTPS');
    } else if (action === 'ipv6-cert') {
      // 证书 SAN 里追加本机 IPv6，签发后可直接用 https://[IPv6]:端口 访问。
      let report = state.ipv6;
      if (!report?.ok) report = await window.zviewerDesktop.command('probe-ipv6', {});
      state.ipv6 = report;
      if (!report?.ok || !report.address) { ui.render(); ui.toast(report?.reason || '没有探测到公网 IPv6'); return; }
      await command('https',{domain:'localhost',ip:report.address});
      ui.render();
      ui.toast(`已按 IPv6 ${report.address} 签发证书` + (state.config.bindHost === '::' ? '' : '；监听范围改为「所有地址 · IPv4 + IPv6」后才能从其他设备访问'));
    } else if (action === 'save-service') {
      const config = serviceValues();
      await command('save',{config}); serviceDraft = null; ui.render(); ui.toast('配置已保存，下次启动服务自动使用；运行中可点击重启生效');
    } else if (action === 'save-frp') {
      const token = $('#frp-token').value;
      await command('save',{config:{frp:state.frp},token:token || undefined}); ui.render(); ui.toast('FRP 配置已保存，密钥已通过 Windows 加密保护');
    } else if (action === 'toggle-frp') { await command(['connecting','registered'].includes(state.server.frp) ? 'frp-stop' : 'frp-start'); ui.render(); }
    else if (action === 'frp-import') {
      const data = await command('frp-config-import');
      if (data?.canceled) return;
      state.frpConfig = { content: data.content, path: data.path, format: data.format };
      state.frpConfigDraft = null; state.frpConfigError = '';
      ui.render();
      ui.toast(`已导入 ${data.name || '配置文件'}，点「保存并连接」开始穿透`);
    } else if (action === 'frp-generate') {
      if (editorContent().trim()) { ui.toast('编辑框已有内容，清空后可以按图形配置重新生成'); return; }
      if ((state.frpConfig?.format || 'toml') !== 'toml') { ui.toast('当前是 YAML/JSON 配置，不能按图形配置填充'); return; }
      state.frpConfigDraft = frpCode(); ui.render();
      ui.toast('已按图形配置生成，请核对地址、端口与密钥');
    } else if (action === 'frp-save') {
      await saveFrpConfig(); ui.render();
      ui.toast(['connecting','registered'].includes(state.server.frp) ? '配置已保存，断开并重新连接后生效' : 'FRP 配置文件已保存');
    } else if (action === 'frp-connect') {
      await saveFrpConfig();
      await command('frp-start');
      ui.render();
      ui.toast('FRP 已启动，日志里可以看到每个代理的注册结果');
    }
    else if (action === 'mesh-save' || action === 'mesh-toggle') {
      await saveMesh();
      if (action === 'mesh-toggle') {
        const running = ['starting', 'running'].includes(state.server.mesh?.state);
        await command(running ? 'mesh-stop' : 'mesh-start');
        ui.render();
        ui.toast(running ? '已退出组网，虚拟 IP 失效' : state.server.mesh?.virtualIp ? `已入网：${state.server.mesh.virtualIp}` : '组网已启动');
      } else {
        ui.render();
        ui.toast('组网配置已保存');
      }
    } else if (action === 'frp-install') {
      await command('component-install', { name: 'frpc' });
      ui.render();
      ui.toast('正在下载 frpc 组件，下载完成后按钮会变成「连接 FRP」');
    } else if (action === 'mesh-install') {
      await command('component-install', { name: 'easytier' });
      ui.render();
      ui.toast('正在下载组网组件，下载完成后按钮会变成「保存并入网」');
    } else if (action === 'mesh-auto') {
      // 自动组网开关：开启走 mesh-auto {enabled:true}（组件未下载会被后端拒绝），
      // 关闭则停止组网并取消自动入网；开启后状态以快照里的 mesh.state 为准。
      const on = Boolean(state.config?.mesh?.enabled) || ['starting', 'running'].includes(state.server.mesh?.state);
      const status = await command('mesh-auto', { enabled: !on });
      ui.render();
      if (on) ui.toast('已关闭自动组网');
      else ui.toast(status?.state === 'running' ? `自动组网已启动${status.virtualIp ? '：' + status.virtualIp : ''}` : '正在启动自动组网');
    } else if (action === 'mesh-generate') {
      const credentials = await command('mesh-generate');
      state.meshDraft = { ...meshValues(), networkName: credentials.networkName };
      state.meshSecretDraft = credentials.networkSecret;
      ui.render();
      ui.toast('已生成新的网络名称与密钥，保存并入网后才生效');
    } else if (action === 'mesh-probe' || action === 'mesh-fill') {
      await probePublicPeers(action === 'mesh-fill');
    } else if (action === 'mesh-config-save' || action === 'mesh-config-connect') {
      await saveMeshConfig(action === 'mesh-config-connect');
    } else if (action === 'mesh-config-import') {
      const data = await command('mesh-config-import');
      if (data?.canceled) return;
      state.meshConfig = { content: data.content, path: data.path, format: data.format };
      state.meshConfigDraft = null; state.meshConfigError = '';
      ui.render();
      ui.toast(`已导入 ${data.name || '配置文件'}，点「保存并入网」开始组网`);
    } else if (action === 'mesh-config-template') {
      if (meshConfigContent().trim()) { ui.toast('编辑框已有内容，清空后才能按图形配置生成'); return; }
      const data = await command('mesh-config-template');
      state.meshConfigDraft = data.content;
      ui.render();
      ui.toast('已按图形配置生成，请核对网络名称、密钥与对端地址');
    } else if (action === 'easyshare-save') {
      const endpoint = ($('#easyshare-endpoint')?.value || '').trim();
      await command('easyshare-save', { endpoint });
      ui.render();
      const status = state.server?.easyShare?.status;
      ui.toast(status === 'ready' ? '分享设置已保存，提取码已发布' : '分享设置已保存，入网就绪后自动发布提取码');
    } else if (action === 'easyshare-rotate') {
      ui.modal(`<h2>更换提取码？</h2><p>更换后旧提取码会失效（边缘节点缓存最多约 5 分钟内清除），已经拿到旧码的观众需要你重新发送新提取码。</p><p class="field-note">不要经常更换提取码：只有怀疑旧码泄露或想作废旧码时再换；频繁更换会给观众添麻烦。</p><div class="modal-actions">${ui.button('取消', 'close-modal', '', '')}${ui.button('确认更换', 'easyshare-rotate-confirm', 'refresh', 'danger')}</div>`);
    } else if (action === 'easyshare-rotate-confirm') {
      $('#modal')?.close();
      await command('easyshare-rotate', {});
      ui.render();
      ui.toast('旧提取码已失效，正在生成并发布新提取码…');
    } else if (action === 'mesh-invite') {
      const data = await command('mesh-invite');
      if (window.copyText) window.copyText(data.text, '入网说明已复制，发给朋友即可');
      else { await navigator.clipboard.writeText(data.text); ui.toast('入网说明已复制，发给朋友即可'); }
    } else if (action === 'mesh-cli-invite') {
      const data = await command('mesh-cli-invite');
      const message = '一键入网参数已复制，粘贴到 ZViewer CLI 的 EasyTier 页面即可加入虚拟局域网（需使用 CLI）';
      if (window.copyText) window.copyText(data.text, message);
      else { await navigator.clipboard.writeText(data.text); ui.toast(message); }
    } else if (action === 'export-frp') await command('export',{kind:'frpc'});    else if (action === 'probe-ipv6') {
      const report = await window.zviewerDesktop.command('probe-ipv6', {});
      state.ipv6 = report; ui.render();
      ui.toast(report.ok ? `公网 IPv6：${report.address}` : '没有探测到公网 IPv6');
    }
    else if (action === 'tunnel-install') {
      await command('component-install', { name: 'cloudflared' });
      ui.render();
      ui.toast('正在下载 cloudflared 组件，下载完成后按钮会变成「一键启动隧道」');
    }
    else if (action === 'tunnel-start') { await command('tunnel-start'); ui.render(); ui.toast('正在检查本机服务和隧道健康度，通过后显示访问地址'); }
    else if (action === 'tunnel-stop') { await command('tunnel-stop'); ui.render(); ui.toast('已停止隧道和自动刷新'); }
    else if (action === 'tunnel-refresh') { await command('tunnel-refresh'); ui.render(); ui.toast('隧道已刷新，正在获取新地址'); }
    else if (action === 'quick-start') { await command('quick-start'); ui.render(); ui.toast('正在自动启动服务、Cloudflare 和 EasyTier'); }
    else if (action === 'quick-stop') { await command('quick-stop'); ui.render(); ui.toast('已停止主服务、Cloudflare 与 EasyTier'); }
    else if (action === 'export-logs') await command('export',{kind:'logs'});
    else if (action === 'export-ca') await command('export',{kind:'ca'});
    else if (action === 'open-data') await command('open-data');
  }
  const actions = new Set(['toggle-run','restart','open-manager','open-web','cli-start','cli-stop','cli-open','cli-save','local-cert','ipv6-cert','start-http','save-service','save-frp','toggle-frp','export-frp','frp-import','frp-save','frp-connect','frp-generate','frp-install','mesh-install','mesh-save','mesh-toggle','mesh-auto','mesh-generate','mesh-invite','mesh-cli-invite','mesh-probe','mesh-fill','mesh-config-save','mesh-config-connect','mesh-config-import','mesh-config-template','easyshare-save','easyshare-rotate','easyshare-rotate-confirm','export-logs','export-ca','open-data','probe-ipv6','tunnel-install','tunnel-start','tunnel-stop','tunnel-refresh','quick-start','quick-stop']);
  function cliValues() { return { port: $('#cli-port').value, autoStart: $('#cli-auto-start').getAttribute('aria-checked') === 'true' }; }
  function meshValues() {
    return {
      networkName: ($('#mesh-name')?.value || '').trim(),
      peers: ($('#mesh-peers')?.value || '').split('\n').map(line => line.trim()).filter(Boolean),
      listenPort: $('#mesh-port')?.value || ''
    };
  }
  // 组网密钥只在提交时读一次，草稿留在内存里，免得状态推送把刚输入的密钥冲掉。
  async function saveMesh() {
    const secret = $('#mesh-secret')?.value || '';
    await command('mesh-save', { config: meshValues(), networkSecret: secret || undefined });
    state.meshDraft = null; state.meshSecretDraft = '';
  }
  // 比较两个对端地址是否同一个：忽略协议前缀与大小写，端口照旧。
  function samePeer(a, b) {
    const norm = value => String(value || '').trim().toLowerCase().replace(/^(tcp|udp|ws|wss):\/\//, '');
    return norm(a) === norm(b);
  }
  // 内置公共中继测速：自动组网「手动选择服务器」用它测试可用性；fill=true 时只把延迟最低的那个写进对端地址
  // —— 对端地址只负责首次发现，连上一个节点后整个网络就都知道了，多填只是备份。
  async function probePublicPeers(fill) {
    const draft = meshValues();
    state.meshProbe = { running: true, at: state.meshProbe?.at || '', results: state.meshProbe?.results || {} };
    if (!fill) ui.render();
    try {
      const list = await command('mesh-probe');
      const results = {};
      for (const item of list || []) results[item.uri] = item;
      state.meshProbe = { running: false, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }), results };
      const usable = Object.values(results).filter(item => item.state === 'ok');
      if (!fill) {
        ui.render();
        ui.toast(usable.length ? `测试完成：${usable.length}/${Object.keys(results).length} 个可连接` : '公共节点都连不上，建议填自建 VPS 地址');
        return;
      }
      if (!usable.length) { ui.render(); ui.toast('没有可连接的公共节点，请稍后重试或用自建 VPS'); return; }
      const fastest = usable.slice().sort((a, b) => a.latencyMs - b.latencyMs)[0];
      const current = draft.peers || [];
      if (current.some(peer => samePeer(peer, fastest.uri))) {
        ui.render();
        ui.toast(`最快节点已在列表里：${fastest.uri}（${fastest.latencyMs} ms）`);
        return;
      }
      if (current.length >= 4) { ui.render(); ui.toast('对端地址已满 4 个，先删掉一个再填'); return; }
      state.meshDraft = { ...draft, peers: [...current, fastest.uri] };
      ui.render();
      ui.toast(`已填入最快节点 ${fastest.uri}（${fastest.latencyMs} ms），保存并入网后生效`);
    } catch (error) {
      state.meshProbe = { ...state.meshProbe, running: false };
      ui.render();
      throw error;
    }
  }
  // 配置文件模式：编辑框内容优先用草稿，保存成功后清掉草稿。
  function meshConfigContent() { return state.meshConfigDraft ?? state.meshConfig?.content ?? ''; }
  async function saveMeshConfig(connect) {
    const content = meshConfigContent();
    if (!content.trim()) { state.meshConfigError = '请先粘贴或导入 EasyTier 配置文件'; ui.render(); throw new Error('请先粘贴或导入 EasyTier 配置文件'); }
    const saved = await command('mesh-config-save', { content, format: 'toml' });
    state.meshConfig = { content: saved.content, path: saved.path, format: saved.format };
    state.meshConfigDraft = null; state.meshConfigError = '';
    // 已在运行时后端会按新配置重新入网，没起来才需要显式启动。
    if (connect && !['starting', 'running'].includes(state.server.mesh?.state)) {
      await command('mesh-start');
      ui.render();
      ui.toast('已保存并入网');
      return;
    }
    ui.render();
    ui.toast(connect ? '已按新配置重新入网' : '配置文件已保存');
  }
  // 切换配置方式与 FRP 一致：只写 mode，表单内容与配置文件都留着。
  async function setMeshMode(mode) {
    const current = state.config?.mesh?.mode === 'config' ? 'config' : 'form';
    if (current === mode) return;
    await command('save', { config: { mesh: { mode } } });
    ui.render();
  }
  document.addEventListener('click',event => {
    if (!state.live) return;
    const cliSwitch = event.target.closest('#cli-auto-start');
    if (cliSwitch) {
      event.preventDefault(); event.stopImmediatePropagation();
      cliSwitch.setAttribute('aria-checked', String(cliSwitch.getAttribute('aria-checked') !== 'true'));
      state.cliDraft = cliValues(); return;
    }
    const httpsSwitch = event.target.closest('#service-https');
    if (httpsSwitch) {
      event.preventDefault(); event.stopImmediatePropagation();
      httpsSwitch.setAttribute('aria-checked', String(httpsSwitch.getAttribute('aria-checked') !== 'true'));
      serviceDraft = serviceValues(); return;
    }
    const pref = event.target.closest('[data-live-pref]');
    if (pref) {
      event.preventDefault(); event.stopImmediatePropagation();
      if ($('#service-port')) serviceDraft = serviceValues();
      command('save',{config:{[pref.dataset.livePref]:!state.config[pref.dataset.livePref]}}).then(()=>ui.render()).catch(error=>ui.toast(error.message.replace(/^.*Error: /,''))); return;
    }
    const meshModeBtn = event.target.closest('[data-mesh-mode]');
    if (meshModeBtn) {
      event.preventDefault(); event.stopImmediatePropagation();
      setMeshMode(meshModeBtn.dataset.meshMode).catch(error=>ui.toast(error.message.replace(/^.*Error: /,'')));
      return;
    }
    const frpModeBtn = event.target.closest('[data-frp-mode]');
    if (frpModeBtn) {
      event.preventDefault(); event.stopImmediatePropagation();
      setFrpMode(frpModeBtn.dataset.frpMode).catch(error=>ui.toast(error.message.replace(/^.*Error: /,'')));
      return;
    }
    const btn=event.target.closest('[data-action]');
    if (btn && actions.has(btn.dataset.action)) {
      event.preventDefault(); event.stopImmediatePropagation();
      act(btn.dataset.action).catch(error=>ui.toast(error.message.replace(/^.*Error: /,'')));
    }
  },true);
  document.addEventListener('change', event => {
    if (!state.live) return;
    // 服务器选择方式：直接保存到组网配置的 peerMode。
    if (event.target.matches('input[data-mesh-peer-mode]')) {
      const peerMode = event.target.value === 'auto' ? 'auto' : 'manual';
      command('mesh-save', { config: { peerMode } })
        .then(() => ui.toast(peerMode === 'auto' ? '已切换为自动选择最快服务器' : '已切换为手动选择服务器'))
        .catch(error => ui.toast(error.message.replace(/^.*Error: /, '')));
      return;
    }
    // 手动选择服务器：选中一个探测结果就把它保存为对端地址。
    if (event.target.matches('input[data-mesh-peer-pick]')) {
      const uri = event.target.value;
      command('mesh-save', { config: { peers: [uri] } })
        .then(() => { state.meshDraft = null; ui.render(); ui.toast(`已保存服务器 ${uri}`); })
        .catch(error => ui.toast(error.message.replace(/^.*Error: /, '')));
      return;
    }
    if (event.target.id !== 'cloudflared-source') return;
    if (busy) { ui.render(); return; }
    const source = event.target.value;
    command('save', { config: { cloudflaredSource: source } })
      .then(() => ui.toast('组件获取源已保存，下载和更新检查均使用此源'))
      .catch(error => ui.toast(error.message.replace(/^.*Error: /, '')))
      .finally(() => ui.render());
  });
  document.addEventListener('input', event => {
    if (state.live && event.target.id === 'mesh-secret') { state.meshSecretDraft = event.target.value; return; }
    if (state.live && event.target.matches('#mesh-name,#mesh-peers,#mesh-port')) { state.meshDraft = meshValues(); return; }
    if (state.live && event.target.matches('#cli-port')) { state.cliDraft = cliValues(); return; }
    if (state.live && event.target.id === 'mesh-config-editor') {
      state.meshConfigDraft = event.target.value;
      state.meshConfigError = '';
      const error = $('#mesh-error'); if (error) error.textContent = '';
      return;
    }
    if (state.live && event.target.id === 'frp-config-editor') {
      // 草稿只留在内存里，切页或收到状态推送都不会丢掉未保存的修改。
      state.frpConfigDraft = event.target.value;
      state.frpConfigError = '';
      const error = $('#frp-error'); if (error) error.textContent = '';
      return;
    }
    if (!state.live || !event.target.matches('#service-port,#rtmp-port,#flv-port,#bind-host,#livekit-tcp-port')) return;
    serviceDraft = serviceValues();
    $('#livekit-udp-port').textContent = $('#service-port').value || '—';
  });
  function init(info) {
    if (initialized) return; initialized = true;
    state.live = true; state.info = info;
    // 网页端由 Go HTTP 服务提供：没有托盘与原生窗口，文案/设置项据此分支。
    const web = info.web === true;
    state.native = info.native !== false;
    state.views = { 'screen-share': () => '<section id="screen-share-root" class="card"></section>', beginner, overview, connect: ui.preview.connect, web: ui.preview.web, frp, cert, cli: ui.preview.cli, mesh: ui.preview.mesh, crawler: window.ZViewerCrawlerPage ? window.ZViewerCrawlerPage.page : ui.preview.crawler, logs, settings }; state.frpConfigOverride = frpCode;
    const buildLabel = $('.build-label');
    if (buildLabel) buildLabel.textContent = web ? `WEB GUI · ${info.version}` : `WINDOWS DESKTOP · ${info.version}`;
    const status = $('.statusbar > span:last-child');
    if (status) status.innerHTML = web
      ? `网页端控制台<span class="footer-separator">/</span>版本 ${esc(info.version)}`
      : `Windows 桌面控制台<span class="footer-separator">/</span>版本 ${esc(info.version)}`;
    // 侧栏品牌副标题同理：桌面版写 Windows 控制台，网页版写网页控制台。
    if (web) { const brandSub = $('.brand small'); if (brandSub) brandSub.textContent = '网页控制台'; }
    sync(info,true);
    ensureFrpConfig();
    ensureIPv6();
    ensureWebBackend();
    window.zviewerDesktop.onUpdate(snapshot => sync(snapshot));
  }
  // 网页端可能在窗口打开之后才监听成功（bind 要几百毫秒），启动瞬态如果不刷新
  // 就会一直显示「未启动 / 还没有可访问地址」。这里 5s 轻量对齐一次；
  // sync(..., false) 不会重绘正在编辑的表单页，不会冲掉草稿。
  window.setInterval(async () => {
    if (!window.zviewerDesktop || document.hidden || busy) return;
    try {
      const snapshot = await window.zviewerDesktop.info();
      sync(snapshot, false);
    } catch { /* 控制台短暂不可用（重启中）时忽略 */ }
  }, 5000);
  window.addEventListener('hashchange', () => setTimeout(() => { ensureIPv6(); ensureWebBackend(); }, 0));
  window.addEventListener('zviewer-ready',event=>init(event.detail));
  if (state.info?.live) init(state.info);
})();
