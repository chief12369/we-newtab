/* ==========================================================================
   sandbox.js — 壁纸渲染器宿主（运行在 manifest sandbox 页里）

   为什么非要在 sandbox 页里渲染：
   Wallpaper Engine 的场景壁纸可以带 SceneScript（WE 自己的脚本），
   webwallgl 用 new Function 来执行它。MV3 扩展页面的 CSP 禁止 unsafe-eval，
   直接跑会抛错，脚本类壁纸就废了。manifest 声明的 sandbox 页面有独立的
   CSP（允许 eval），所以把「渲染」这件事整个搬到这里，再用 postMessage
   把字节喂进来。
   ========================================================================== */

'use strict';

const host = document.getElementById('host');
const WE = window.WebWallGL;

let inst = null;
let generation = 0;

function post(payload) {
  try {
    parent.postMessage(payload, '*');
  } catch (_) { /* 父页已销毁，忽略 */ }
}

function fail(where, err) {
  console.error('[' + where + ']', err);
  post({
    type: 'error',
    message: (err && (err.message || err.reason)) || String(err),
    where: where,
  });
}

function teardown() {
  if (!inst) return;
  try { inst.pause(); } catch (_) {}
  try { inst.destroy ? inst.destroy() : null; } catch (_) {}
  inst = null;
  // 把上一次可能残留的画布清掉，避免叠影
  host.replaceChildren();
}

/* ── 场景壁纸（scene.pkg） ───────────────────────────────── */
function sceneOptions(msg, withScripts) {
  return {
    source: WE.bytesSource(msg.pkg, msg.project || null, msg.key || undefined),
    fit: 'cover',
    fps: msg.fps || 60,
    volume: 0,
    autoplay: true,
    fadeIn: true,
    renderDpr: 0,
    scripts: withScripts,
    onReady: (info) => {
      if (generation !== msg.gen) return;
      post({ type: 'ready', gen: msg.gen, info: safeInfo(info) });
    },
    onError: (err) => {
      if (generation !== msg.gen) return;
      fail('mount', err);
    },
    onDiagnostic: (text, level) => {
      if (level === 'error') console.warn('[we]', text);
    },
  };
}

/** eval 被 CSP 拦了 —— 通常是 unsafe-eval 没生效 */
function isEvalBlocked(err) {
  const s = String((err && (err.message || err.name)) || err);
  return /unsafe-eval|Content Security Policy|EvalError|CSP/i.test(s);
}

async function loadScene(msg) {
  const pkg = msg.pkg;                     // ArrayBuffer（transfer 过来的）
  if (!pkg) throw new Error('没有收到 scene.pkg 数据');

  const wantScripts = msg.scripts !== false;

  try {
    inst = await WE.mount(host, sceneOptions(msg, wantScripts));
  } catch (err) {
    // 兜底：脚本被 CSP 拦住时，关掉 SceneScript 再挂一次。
    // 画面还在，只是失去壁纸自带的脚本科目的交互动画。
    if (wantScripts && isEvalBlocked(err)) {
      console.warn('[we] 脚本被 CSP 拦截，降级为无脚本渲染', err);
      teardown();
      post({
        type: 'notice',
        gen: msg.gen,
        message: '这张壁纸的脚本被浏览器策略拦下了，已按静态模式播放。',
      });
      inst = await WE.mount(host, sceneOptions(msg, false));
    } else {
      throw err;
    }
  }

  if (generation === msg.gen) post({ type: 'ready', gen: msg.gen });
}

function safeInfo(info) {
  try {
    return JSON.parse(JSON.stringify(info || {}));
  } catch (_) {
    return {};
  }
}

/* ── 视频 / 图片壁纸 ─────────────────────────────────────── */
async function loadMedia(msg) {
  const blob = msg.blob;
  if (!blob) throw new Error('没有收到媒体数据');

  inst = await WE.mount(host, {
    source: WE.mediaSource(blob, { type: msg.kind === 'image' ? 'image' : 'video' }),
    fit: 'cover',
    fps: msg.fps || 60,
    volume: 0,
    autoplay: true,
    fadeIn: true,
    renderDpr: 0,
    onReady: () => {
      if (generation === msg.gen) post({ type: 'ready', gen: msg.gen });
    },
    onError: (err) => {
      if (generation === msg.gen) fail('mount', err);
    },
  });

  if (generation === msg.gen) post({ type: 'ready', gen: msg.gen });
}

/* ── 消息路由 ───────────────────────────────────────────── */
window.addEventListener('message', async (event) => {
  if (event.source !== parent) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  try {
    switch (msg.type) {
      case 'load': {
        generation = msg.gen;
        teardown();
        post({ type: 'loading', gen: msg.gen });
        if (msg.kind === 'media') await loadMedia(msg);
        else await loadScene(msg);
        break;
      }

      case 'pause':
        if (inst) { try { inst.pause(); } catch (_) {} }
        break;

      case 'resume':
        if (inst) { try { inst.resume(); } catch (_) {} }
        break;

      case 'fps':
        if (inst) { try { inst.setFps(msg.value); } catch (_) {} }
        break;

      case 'quality':
        if (inst) { try { inst.setQuality(msg.value || {}); } catch (_) {} }
        break;

      case 'ping':
        post({ type: 'pong', gen: generation });
        break;

      case 'stats':
        post({
          type: 'stats',
          gen: generation,
          stats: inst && inst.stats ? safeInfo(inst.stats) : null,
        });
        break;

      case 'capture': {
        // 抓一帧当前画面，父页存起来当"下次打开时的占位图"
        let url = null;
        if (inst && typeof inst.captureAsync === 'function') {
          try { url = await inst.captureAsync(1920); } catch (_) { url = null; }
        }
        post({ type: 'captured', gen: msg.gen, dataUrl: url || null });
        break;
      }
    }
  } catch (err) {
    fail(msg.type, err);
  }
});

/* 渲染器自身就绪，通知父页可以开始发壁纸了 */
post({ type: 'boot' });

/* WebGL 上下文丢失时给出可读提示 */
window.addEventListener('webglcontextlost', () => {
  post({ type: 'error', message: '显卡上下文丢失，刷新页面即可恢复' });
}, true);
