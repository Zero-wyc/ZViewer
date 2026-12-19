// 桌面「角色窗口」外壳：
// - 无边框、无标题栏、整窗透明，只有角色页 iframe
// - 鼠标在窗口内移动时显示工具条（置顶 / 关闭）；移开 3 秒后隐藏，只留角色
// - 右下角抓手调整窗口大小（无边框窗口没有原生边框可拖）
//
// 与评论窗（comments-window.js）同一套骨架，去掉背景透明度与文字颜色的部分：
// 角色窗要的就是完全透明，没有任何可调的东西。
(() => {
  'use strict';
  const api = () => window.go?.main?.PanelWindow;
  const runtime = () => window.runtime;
  const frame = document.getElementById('page');
  const toolbar = document.getElementById('toolbar');
  const pin = document.getElementById('pin');
  const close = document.getElementById('close');
  const resizeHandle = document.getElementById('resize');

  const HIDE_DELAY_MS = 3000;

  let pinned = true;
  let hovered = false;
  let hideTimer = null;

  const clearHideTimer = () => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  /** iframe 当前来源：只允许同源（后端页面）互发消息，目标也不再用 '*' */
  const frameOrigin = () => {
    try {
      const src = frame.getAttribute('src');
      return src ? new URL(src, location.href).origin : '';
    } catch {
      return '';
    }
  };
  const postToFrame = (message) => {
    const origin = frameOrigin();
    if (!origin) return;
    try { frame.contentWindow?.postMessage(message, origin); } catch { /* iframe 还没就绪，忽略 */ }
  };
  const fromFrame = (event) => {
    const origin = frameOrigin();
    return Boolean(origin) && event.source === frame.contentWindow && event.origin === origin;
  };

  /** 通知 iframe 当前是否悬停：页面据此决定要不要展开自己的工具（暂未使用，留给后续） */
  const postHover = (value) => {
    postToFrame({ type: 'zviewer:live2d-hover', hover: value });
  };

  const renderHover = (value) => {
    if (hovered === value) {
      if (value) clearHideTimer();
      return;
    }
    hovered = value;
    document.body.classList.toggle('hovered', value);
    postHover(value);
    if (value) clearHideTimer();
  };

  const scheduleHide = () => {
    clearHideTimer();
    hideTimer = setTimeout(() => renderHover(false), HIDE_DELAY_MS);
  };

  const renderPin = () => {
    pin.textContent = pinned ? '取消置顶' : '置顶';
    pin.classList.toggle('active', pinned);
  };

  const boot = async () => {
    // iframe 每次加载完都要重新下发一次悬停状态（换页/重载会丢）
    frame.addEventListener('load', () => postHover(hovered));
    try {
      const info = await api().Info();
      if (info && info.url) frame.src = info.url;
      if (info && typeof info.pinned === 'boolean') pinned = info.pinned;
    } catch (err) {
      console.error('角色窗口初始化失败', err);
    }
    renderPin();
  };

  // iframe 内部把鼠标进入/离开窗口的事件转发过来（页面自己的 pointer-events
  // 是 none 的那一层在房间页，这里整页可命中，所以事件一定收得到）
  window.addEventListener('message', (event) => {
    if (!fromFrame(event)) return;
    const data = event.data;
    if (!data || typeof data.type !== 'string') return;
    if (data.type === 'zviewer:live2d-pointer') {
      if (data.hover) renderHover(true);
      else scheduleHide();
    }
  });

  // 鼠标停在工具条上时不隐藏（iframe 此时已经收到 pointerleave）
  toolbar.addEventListener('pointerenter', () => renderHover(true));
  toolbar.addEventListener('pointerleave', () => scheduleHide());

  pin.addEventListener('click', async () => {
    const next = !pinned;
    try {
      await api().SetPinned(next);
      pinned = next;
      renderPin();
    } catch (err) {
      console.error('切换置顶失败', err);
    }
  });

  close.addEventListener('click', () => {
    Promise.resolve(api()?.Close()).catch(() => window.close());
  });

  // 无边框窗口没有原生缩放边框，这里用右下角抓手调 WindowSetSize
  let resizeStart = null;
  resizeHandle.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    resizeStart = {
      x: event.screenX,
      y: event.screenY,
      w: window.outerWidth,
      h: window.outerHeight,
    };
    resizeHandle.setPointerCapture(event.pointerId);
  });
  resizeHandle.addEventListener('pointermove', (event) => {
    if (!resizeStart) return;
    const width = Math.max(200, resizeStart.w + (event.screenX - resizeStart.x));
    const height = Math.max(160, resizeStart.h + (event.screenY - resizeStart.y));
    runtime()?.WindowSetSize(width, height);
  });
  const endResize = () => {
    resizeStart = null;
  };
  resizeHandle.addEventListener('pointerup', endResize);
  resizeHandle.addEventListener('pointercancel', endResize);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
