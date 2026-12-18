/* ==========================================================================
   newtab.js — WE 新标签页

   设计要点（对着你提的两个要求来的）：
   1) 「关掉就不跑」：渲染只发生在这个新标签页里。标签页一关，WebGL 上下文
      跟着销毁，GPU/CPU 归零。没有 service worker、没有本地服务器、没有常驻进程。
      切到别的标签页还会主动 pause()，连后台帧都省掉。
   2) 「从 wallpaper 导入」：用目录选择器读 Steam 创意工坊目录
      (…/workshop/content/431960)，识别 scenery/video 壁纸，把需要的文件
      复制进浏览器本地存储。之后每次开新标签页直接读本地，不再碰磁盘和 Steam。
   ========================================================================== */

'use strict';

/* ── 常量 ──────────────────────────────────────────────── */
const DB_NAME = 'we-newtab';
const DB_VER = 1;
const STORE_WP = 'wallpapers';
const STORE_KV = 'kv';
const LS_SETTINGS = 'we.settings.v1';
const LS_CURRENT = 'we.current.v1';

const WORKSHOP_HINT = String.raw`C:\Program Files (x86)\Steam\steamapps\workshop\content\431960`;
const VIDEO_EXT = ['mp4', 'webm', 'mov', 'm4v'];

const DEFAULT_SETTINGS = {
  clock: true,
  search: true,
  fps: 60,
  dim: 18,
  blur: 0,
  scripts: true,
};

/* ── DOM ───────────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);

const els = {
  view: $('view'),
  poster: $('poster'),
  scrim: $('scrim'),
  ui: $('ui'),
  greeting: $('greeting'),
  clock: $('clock'),
  date: $('date'),
  hint: $('hint'),
  searchForm: $('searchForm'),
  searchInput: $('searchInput'),
  status: $('status'),
  statusText: $('statusText'),
  setup: $('setup'),
  picker: $('picker'),
  pickerTitle: $('pickerTitle'),
  pickerGrid: $('pickerGrid'),
  pickerEmpty: $('pickerEmpty'),
  drawer: $('drawer'),
  currentName: $('currentName'),
  storageInfo: $('storageInfo'),
};

/* ── 状态 ──────────────────────────────────────────────── */
let settings = { ...DEFAULT_SETTINGS };
let currentId = null;
let sandboxReady = false;
let pendingLoad = null;
let mountGen = 0;
let previewUrls = [];
let pickerHandles = [];

/* 占位图与首帧缓存 */
let posterUrl = null;          // 当前显示中的占位图 objectURL
let currentRec = null;         // 当前挂载的壁纸记录（捕获首帧后写回用）
let captureTimer = 0;

/* ==========================================================================
   占位图：让"打开新标签页"看起来是瞬时的

   实时壁纸要等 pkg 解析 + GPU 出首帧（~1s）。这段时间先显示一张静态图：
   优先用上次渲染出的首帧（跟实时画面逐像素一致，交叉淡入看不出接缝），
   没有就用导入时留的作者预览图。两者都没有才退回转圈。
   ========================================================================== */
function showPoster(rec) {
  const blob = (rec && (rec.poster || rec.preview)) || null;
  if (!blob) return false;

  let url;
  try { url = URL.createObjectURL(blob); } catch (_) { return false; }

  const prev = posterUrl;
  posterUrl = url;
  els.poster.style.backgroundImage = 'url("' + url + '")';
  els.poster.style.filter = settings.blur > 0 ? 'blur(' + settings.blur + 'px)' : 'none';
  // 下一帧再加 show，保证 opacity 过渡从 0 开始
  requestAnimationFrame(() => {
    if (posterUrl === url) els.poster.classList.add('show');
  });
  if (prev) { try { URL.revokeObjectURL(prev); } catch (_) {} }
  return true;
}

function clearPoster() {
  els.poster.classList.remove('show');
  const u = posterUrl;
  posterUrl = null;
  // 等 opacity 过渡走完再清背景、释放内存
  setTimeout(() => {
    if (posterUrl) return;
    els.poster.style.backgroundImage = '';
    if (u) { try { URL.revokeObjectURL(u); } catch (_) {} }
  }, 520);
}

/** 就绪一小会儿后，抓一帧存下来当"下次的首帧"，只抓一次 */
function schedulePosterCapture(gen, rec) {
  clearTimeout(captureTimer);
  if (!rec || rec.poster) return;          // 已有缓存帧
  captureTimer = setTimeout(() => {
    if (gen !== mountGen) return;
    sendToSandbox({ type: 'capture', gen });
  }, 1500);
}

async function savePoster(rec, dataUrl) {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    if (!blob || blob.size < 512) return;
    const updated = Object.assign({}, rec, { poster: blob });
    await dbPut(STORE_WP, updated);
    if (currentRec && currentRec.id === rec.id) currentRec = updated;
  } catch (_) { /* 存不下就算了，下次继续用预览图 */ }
}

/* ==========================================================================
   IndexedDB
   ========================================================================== */
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_WP)) {
        db.createObjectStore(STORE_WP, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_KV)) {
        db.createObjectStore(STORE_KV);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGet(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbPut(store, value, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const s = tx.objectStore(store);
    const req = key === undefined ? s.put(value) : s.put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function dbAll(store) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function dbClear(store) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function dbDel(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

/* ==========================================================================
   设置
   ========================================================================== */
function loadSettings() {
  try {
    const raw = localStorage.getItem(LS_SETTINGS);
    settings = { ...DEFAULT_SETTINGS, ...(raw ? JSON.parse(raw) : {}) };
  } catch (_) {
    settings = { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try { localStorage.setItem(LS_SETTINGS, JSON.stringify(settings)); } catch (_) {}
}

function applySettings() {
  els.ui.hidden = false;
  els.clock.parentElement.style.display = settings.clock ? '' : 'none';
  els.searchForm.style.display = settings.search ? '' : 'none';
  els.hint.style.display = settings.search ? '' : 'none';
  els.scrim.style.opacity = String(settings.dim / 100);
  els.view.style.filter = settings.blur > 0 ? `blur(${settings.blur}px)` : 'none';
  els.poster.style.filter = settings.blur > 0 ? `blur(${settings.blur}px)` : 'none';

  // 抽屉内的控件回填
  $('optClock').checked = settings.clock;
  $('optSearch').checked = settings.search;
  $('optDim').value = String(settings.dim);
  $('lblDim').textContent = settings.dim + '%';
  $('optBlur').value = String(settings.blur);
  $('lblBlur').textContent = settings.blur + 'px';

  syncSeg('segFps', String(settings.fps));
  syncSeg('segScripts', settings.scripts ? '1' : '0');
}

function syncSeg(id, value) {
  const seg = $(id);
  if (!seg) return;
  [...seg.children].forEach((b) => b.classList.toggle('on', b.dataset.v === value));
}

/* ==========================================================================
   沙箱通信
   ========================================================================== */
function frameWindow() {
  return els.view.contentWindow;
}

function sendToSandbox(msg, transfer) {
  const w = frameWindow();
  if (!w) return;
  try {
    w.postMessage(msg, '*', transfer || []);
  } catch (err) {
    console.error('postMessage 失败', err);
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== frameWindow()) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  switch (msg.type) {
    case 'boot':
      sandboxReady = true;
      if (pendingLoad) {
        const run = pendingLoad;
        pendingLoad = null;
        run();
      }
      break;

    case 'ready':
      if (msg.gen !== mountGen) return;
      els.view.classList.add('ready');
      hideStatus();
      // 实时画面淡入完成后，再把底下的占位图撤掉
      setTimeout(() => {
        if (msg.gen === mountGen) clearPoster();
      }, 540);
      schedulePosterCapture(msg.gen, currentRec);
      break;

    case 'captured':
      if (msg.gen !== mountGen) return;
      if (msg.dataUrl && currentRec) savePoster(currentRec, msg.dataUrl);
      break;

    case 'loading':
      // 保持「准备中」提示
      break;

    case 'notice':
      toast(msg.message || '');
      break;

    case 'error':
      if (msg.gen && msg.gen !== mountGen) return;
      showError(msg.message || '这张壁纸渲染失败了');
      break;
  }
});

/* ==========================================================================
   挂载壁纸
   ========================================================================== */
function showStatus(text) {
  els.status.hidden = false;
  els.status.classList.remove('error');
  els.statusText.textContent = text;
}

function hideStatus() {
  els.status.hidden = true;
  els.status.classList.remove('error');
}

function showError(text) {
  // mount 失败时 onError 回调和 Promise 拒绝会各报一次，同一条消息只显示一次
  if (!els.status.hidden && els.status.classList.contains('error') &&
      els.statusText.textContent === text) return;
  els.status.hidden = false;
  els.status.classList.add('error');
  els.statusText.textContent = text;
  els.view.classList.remove('ready');
}

/** 轻提示，几秒后自己消失 */
function toast(text) {
  if (!text) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 320);
  }, 4200);
}

async function applyRecord(rec) {
  if (!rec) return;

  mountGen++;
  const gen = mountGen;
  pendingLoad = null;
  currentRec = rec;

  els.view.classList.remove('ready');

  // 有占位图就直接顶上（看起来是瞬时的）；没有才展示转圈
  if (showPoster(rec)) hideStatus();
  else showStatus('正在准备壁纸…');

  const run = async () => {
    try {
      if (rec.kind === 'scene') {
        if (!rec.pkg) throw new Error('这张壁纸的 scene.pkg 不在本地存储里，请重新导入');
        const buf = await rec.pkg.arrayBuffer();
        sendToSandbox({
          type: 'load',
          gen,
          kind: 'scene',
          pkg: buf,
          project: rec.project || null,
          key: rec.id,
          fps: settings.fps,
          scripts: settings.scripts,
        }, [buf]);
      } else {
        if (!rec.media) throw new Error('这张壁纸的媒体文件不在本地存储里，请重新导入');
        sendToSandbox({
          type: 'load',
          gen,
          kind: 'media',
          blob: rec.media,
          fps: settings.fps,
        });
      }
    } catch (err) {
      showError((err && err.message) || String(err));
    }
  };

  if (sandboxReady) run();
  else pendingLoad = run;
}

/* ==========================================================================
   导入：读 Steam 创意工坊目录
   ========================================================================== */
function isVideoFile(name) {
  const ext = name.split('.').pop().toLowerCase();
  return VIDEO_EXT.includes(ext);
}

/** 探查一个目录，判断它是不是一张能用的壁纸 */
async function inspectDir(dirHandle, fallbackId) {
  let project = null;
  try {
    const pj = await dirHandle.getFileHandle('project.json');
    const text = await (await pj.getFile()).text();
    project = JSON.parse(text);
  } catch (_) { /* 很多壁纸没有 project.json，正常 */ }

  let kind = null;
  try {
    await dirHandle.getFileHandle('scene.pkg');
    kind = 'scene';
  } catch (_) {
    // 视频壁纸：找 mp4/webm
    try {
      for await (const [name, h] of dirHandle.entries()) {
        if (h.kind === 'file' && isVideoFile(name)) { kind = 'video'; break; }
      }
    } catch (_) {}
  }

  if (!kind) {
    // 网页壁纸（index.html）暂时不支持：需要 HTTP 环境加载子资源
    try {
      await dirHandle.getFileHandle('index.html');
      kind = 'web';
    } catch (_) { return null; }
  }

  let title = project && (project.title || project.name) ? String(project.title || project.name) : '';
  if (!title) title = '壁纸 ' + fallbackId;

  return { id: String(fallbackId), title, kind, project, dirHandle };
}

/** 在目录里找预览图 */
async function readPreview(dirHandle) {
  for (const name of ['preview.jpg', 'preview.png', 'preview.gif', 'preview.webp']) {
    try {
      const fh = await dirHandle.getFileHandle(name);
      const file = await fh.getFile();
      if (file.size > 0) return URL.createObjectURL(file);
    } catch (_) {}
  }
  return null;
}

/** 同上的"返回文件本身"版本 —— 导入时存一份，当占位图兜底 */
async function readPreviewBlob(dirHandle) {
  for (const name of ['preview.jpg', 'preview.png', 'preview.webp']) {   // gif 动图不存，静态图够了
    try {
      const fh = await dirHandle.getFileHandle(name);
      const file = await fh.getFile();
      if (file.size > 0 && file.size < 8 * 1048576) return file;
    } catch (_) {}
  }
  return null;
}

/** 并发受限的 map */
async function mapLimit(items, limit, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (cursor < items.length) {
      const i = cursor++;
      try { out[i] = await worker(items[i], i); } catch (_) { out[i] = null; }
    }
  });
  await Promise.all(runners);
  return out;
}

/** 拿到创意工坊根目录（优先复用上次授权过的句柄） */
async function getRootDir() {
  if (!window.showDirectoryPicker) {
    throw new Error('当前浏览器不支持目录选择，请把 Edge 更新到较新版本');
  }

  // 1) 尝试复用上次的句柄，省掉每次翻文件夹
  try {
    const saved = await dbGet(STORE_KV, 'rootHandle');
    if (saved) {
      let perm = await saved.queryPermission({ mode: 'read' });
      if (perm === 'prompt') perm = await saved.requestPermission({ mode: 'read' });
      if (perm === 'granted') return saved;
    }
  } catch (_) { /* 句柄失效，走重新选择 */ }

  // 2) 重新选
  let root = await window.showDirectoryPicker({ id: 'we-workshop', mode: 'read' });
  try { await dbPut(STORE_KV, root, 'rootHandle'); } catch (_) {}
  return root;
}

async function openPickerFromRoot() {
  let root;
  try {
    root = await getRootDir();
  } catch (err) {
    if (err && err.name === 'AbortError') return;   // 用户取消
    alert((err && err.message) || '打开目录失败');
    return;
  }

  els.setup.hidden = true;
  openPickerShell('正在扫描壁纸…');

  // 先看根目录本身是不是一张壁纸（用户可能直接选了单张壁纸的文件夹）
  const self = await inspectDir(root, root.name);
  if (self) {
    renderOneCard(self);
    return;
  }

  const dirs = [];
  for await (const [name, handle] of root.entries()) {
    if (handle.kind === 'directory') dirs.push({ name, handle });
  }

  if (!dirs.length) {
    els.pickerEmpty.hidden = false;
    els.pickerTitle.textContent = '没找到壁纸';
    return;
  }

  els.pickerTitle.textContent = `扫描到 ${dirs.length} 个文件夹…`;

  let done = 0;
  const found = [];

  await mapLimit(dirs, 6, async (d) => {
    const info = await inspectDir(d.handle, d.name);
    done++;
    els.pickerTitle.textContent = `正在扫描 ${done}/${dirs.length}…`;
    if (info) {
      found.push(info);
      const url = await readPreview(d.handle);
      if (url) previewUrls.push(url);
      renderCard(info, url);
    }
  });

  els.pickerTitle.textContent = found.length
    ? `找到 ${found.length} 张壁纸`
    : '没找到壁纸';
  els.pickerEmpty.hidden = found.length > 0;
}

/* ── 拾取界面 ──────────────────────────────────────────── */
function openPickerShell(title) {
  clearPreviewUrls();
  els.pickerGrid.replaceChildren();
  pickerHandles = [];
  els.pickerEmpty.hidden = true;
  els.pickerTitle.textContent = title;
  els.picker.hidden = false;
}

function renderCard(info, previewUrl) {
  const card = document.createElement('button');
  card.className = 'card';
  card.type = 'button';
  card.disabled = info.kind === 'web';
  card.title = info.kind === 'web' ? '网页壁纸暂不支持' : info.title;

  const img = document.createElement('img');
  img.className = 'thumb';
  img.alt = '';
  img.loading = 'lazy';
  if (previewUrl) img.src = previewUrl;
  else img.style.background = 'linear-gradient(135deg,#1b1f28,#2a3242)';
  card.appendChild(img);

  const meta = document.createElement('div');
  meta.className = 'meta';

  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = info.title;
  meta.appendChild(name);

  const tag = document.createElement('span');
  tag.className = 'tag' + (info.kind === 'video' ? ' video' : info.kind === 'web' ? ' web' : '');
  tag.textContent = info.kind === 'scene' ? '场景' : info.kind === 'video' ? '视频' : '网页·暂不支持';
  meta.appendChild(tag);

  card.appendChild(meta);

  card.addEventListener('click', () => {
    if (info.kind === 'web') return;
    importAndApply(info);
  });

  els.pickerGrid.appendChild(card);
}

function renderOneCard(info) {
  els.pickerTitle.textContent = '找到 1 张壁纸';
  readPreview(info.dirHandle).then((url) => {
    if (url) previewUrls.push(url);
    renderCard(info, url);
  });
}

function clearPreviewUrls() {
  previewUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (_) {} });
  previewUrls = [];
}

/* ==========================================================================
   导入并应用
   ========================================================================== */
async function importAndApply(info) {
  if (info.kind === 'web') return;

  const card = [...els.pickerGrid.children].find((c) => c.title === info.title);
  if (card) card.style.opacity = '.45';

  try {
    const rec = {
      id: info.id,
      title: info.title,
      kind: info.kind,
      project: info.project || null,
      addedAt: Date.now(),
      size: 0,
    };

    if (info.kind === 'scene') {
      const fh = await info.dirHandle.getFileHandle('scene.pkg');
      rec.pkg = await fh.getFile();
      rec.size = rec.pkg.size;
    } else {
      let videoName = null;
      for await (const [name, h] of info.dirHandle.entries()) {
        if (h.kind === 'file' && isVideoFile(name)) { videoName = name; break; }
      }
      if (!videoName) throw new Error('这个文件夹里没有视频文件');
      const fh = await info.dirHandle.getFileHandle(videoName);
      rec.media = await fh.getFile();
      rec.size = rec.media.size;
    }

    // 留一份作者预览图，当"首帧还没抓出来"时的占位图
    try { rec.preview = await readPreviewBlob(info.dirHandle); } catch (_) {}

    await dbPut(STORE_WP, rec);
    currentId = rec.id;
    localStorage.setItem(LS_CURRENT, rec.id);

    closePicker();
    await applyRecord(rec);
    refreshCurrentName(rec.title);
    updateStorageInfo();
  } catch (err) {
    alert('导入失败：' + ((err && err.message) || String(err)));
    if (card) card.style.opacity = '';
  }
}

function closePicker() {
  els.picker.hidden = true;
  clearPreviewUrls();
  els.pickerGrid.replaceChildren();
}

function refreshCurrentName(title) {
  els.currentName.textContent = title || '—';
}

async function updateStorageInfo() {
  try {
    const est = await navigator.storage.estimate();
    const used = est.usage || 0;
    const list = await dbAll(STORE_WP);
    const mb = (used / 1048576).toFixed(1);
    els.storageInfo.textContent = `已导入 ${list.length} 张 · 占用约 ${mb} MB`;
  } catch (_) {
    els.storageInfo.textContent = '—';
  }
}

/* ==========================================================================
   时钟 / 问候
   ========================================================================== */
const WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function greetingFor(h) {
  if (h < 5) return '夜深了';
  if (h < 9) return '早上好';
  if (h < 12) return '上午好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  if (h < 23) return '晚上好';
  return '夜深了';
}

function tick() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  els.clock.textContent = `${hh}:${mm}`;
  els.greeting.textContent = greetingFor(now.getHours());
  els.date.textContent =
    `${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日　${WEEK[now.getDay()]}`;
}

function startClock() {
  tick();
  const delay = 1000 - (Date.now() % 1000);
  setTimeout(() => {
    tick();
    setInterval(tick, 1000);
  }, delay);
}

/* ==========================================================================
   交互
   ========================================================================== */
function bindSearch() {
  els.searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = els.searchInput.value.trim();
    if (!q) return;
    location.href = 'https://www.bing.com/search?q=' + encodeURIComponent(q);
  });

  // 直接打字就开始搜索
  window.addEventListener('keydown', (e) => {
    if (!settings.search) return;
    if (e.target instanceof HTMLInputElement) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key.length === 1 && e.key !== ' ') {
      els.searchInput.focus();
      els.searchInput.value = e.key;
      els.hint.classList.add('gone');
      e.preventDefault();
    }
  });
}

function bindUI() {
  $('btnSettings').addEventListener('click', () => {
    els.drawer.hidden = false;
    updateStorageInfo();
  });
  $('btnCloseDrawer').addEventListener('click', () => { els.drawer.hidden = true; });
  els.drawer.addEventListener('click', (e) => {
    if (e.target === els.drawer) els.drawer.hidden = true;
  });

  $('btnPickRoot').addEventListener('click', openPickerFromRoot);
  $('btnPickOne').addEventListener('click', async () => {
    try {
      const dir = await window.showDirectoryPicker({ mode: 'read' });
      const info = await inspectDir(dir, dir.name);
      if (!info) { alert('这个文件夹里没找到 scene.pkg 或视频文件'); return; }
      els.setup.hidden = true;
      openPickerShell('找到 1 张壁纸');
      renderOneCard(info);
    } catch (err) {
      if (err && err.name !== 'AbortError') alert((err && err.message) || '打开失败');
    }
  });

  $('btnClosePicker').addEventListener('click', () => {
    closePicker();
    if (!currentId) els.setup.hidden = false;
  });

  $('btnChange').addEventListener('click', () => {
    els.drawer.hidden = true;
    openPickerFromRoot();
  });

  $('btnReimport').addEventListener('click', () => {
    els.drawer.hidden = true;
    els.setup.hidden = false;
  });

  // 开关与滑块
  $('optClock').addEventListener('change', (e) => {
    settings.clock = e.target.checked; saveSettings(); applySettings();
  });
  $('optSearch').addEventListener('change', (e) => {
    settings.search = e.target.checked; saveSettings(); applySettings();
  });
  $('optDim').addEventListener('input', (e) => {
    settings.dim = Number(e.target.value); saveSettings(); applySettings();
  });
  $('optBlur').addEventListener('input', (e) => {
    settings.blur = Number(e.target.value); saveSettings(); applySettings();
  });

  $('segFps').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    settings.fps = Number(b.dataset.v);
    saveSettings(); applySettings();
    sendToSandbox({ type: 'fps', value: settings.fps });
  });

  $('segScripts').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    settings.scripts = b.dataset.v === '1';
    saveSettings(); applySettings();
    // 脚本开关需要重新挂载才生效
    reloadCurrent();
  });

  $('btnClear').addEventListener('click', async () => {
    if (!confirm('清空所有已导入的壁纸？这会从浏览器本地存储里删掉，原文件不受影响。')) return;
    await dbClear(STORE_WP);
    await dbDel(STORE_KV, 'rootHandle');
    localStorage.removeItem(LS_CURRENT);
    location.reload();
  });
}

function reloadCurrent() {
  if (!currentId) return;
  dbGet(STORE_WP, currentId).then((rec) => { if (rec) applyRecord(rec); });
}

/* 省电：切走标签页就暂停，回来再继续 */
function bindVisibility() {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) sendToSandbox({ type: 'pause' });
    else sendToSandbox({ type: 'resume' });
  });
  window.addEventListener('pagehide', () => sendToSandbox({ type: 'pause' }));
}

/* ==========================================================================
   启动
   ========================================================================== */
async function boot() {
  loadSettings();
  applySettings();
  startClock();
  bindSearch();
  bindUI();
  bindVisibility();

  const saved = localStorage.getItem(LS_CURRENT);
  if (saved) {
    const rec = await dbGet(STORE_WP, saved);
    if (rec) {
      currentId = rec.id;
      refreshCurrentName(rec.title);
      await applyRecord(rec);
      return;
    }
    localStorage.removeItem(LS_CURRENT);
  }

  // 没有壁纸：显示引导
  els.setup.hidden = false;
  els.view.style.background = '#0a0b0e';
}

boot();
