/* ============================================================
 * 1024 私人阅读器
 * - 内容存放于 GitHub 私有仓库 yun-ai-base/book-1024
 * - 通过 GitHub API + 用户自己的 token（Bearer）读取
 * - 书单优先读仓库内 books.json，失败回退内置 BUILTIN_BOOKS
 * - 文件按目录 sha 做 IndexedDB 缓存，仅变化时重新拉取
 * - token 仅存浏览器 localStorage，不发往 GitHub 以外域名
 * ============================================================ */
'use strict';

/* ---------- 配置 ---------- */
const CONFIG = {
  owner: 'yun-ai-base',
  repo: 'book-1024',
  branch: 'main',
  apiBase: 'https://api.github.com'
};
const KEYS = {
  token: 'bk1024_token',
  font: 'bk1024_font',
  theme: 'bk1024_theme',
  fontFamily: 'bk1024_fontfamily',
  chapter: 'bk1024_chapter',
  scroll: 'bk1024_scroll'
};
const DEFAULT_ICON = '📖';
/* 书单中的特殊入口：X 私密长文（长文数据来自 yun-ai-base/x-longreads，由 longreads.js 渲染） */
const LONGREADS_ENTRY = { id: 'x-longreads', type: 'longreads', title: 'X 私密长文', icon: '📰' };
const THEMES = ['light', 'sepia', 'dark'];
const THEME_NAMES = { light: '亮色', sepia: '羊皮纸', dark: '夜间' };
const FONT_MIN = 13;
const FONT_MAX = 26;
const FONT_DEFAULT = 17;
const MAX_SEARCH_HITS = 60;
const DB_NAME = 'bk1024_cache';
const DB_STORE = 'files';
const SEP_RE = /^[*＊]{5,}$/;
const HEADING_RE = /^第\s*[0-9０-９一二三四五六七八九十百千零〇两]+\s*[章回节]/;

/* 内置书单：books.json 不可用时的兜底（与原版一致） */
const BUILTIN_BOOKS = [
  {
    id: 'baijie', file: 'baijie.md', title: '白洁传', icon: '📕',
    chapterTitles: {
      1: '失身的新婚少妇', 2: '欲望中沉浮一夜哀羞', 3: '流氓与少女',
      4: '偷情的少妇', 5: '过去的哀伤', 6: '放纵的外出学习',
      7: '红杏再出墙', 8: '风情万种', 9: '欲海娇妻',
      10: '一路风流荡少妇', 11: '意乱情迷'
    }
  },
  {
    id: 'zhangmin', file: 'zhangmin.md', title: '张敏传', icon: '📗',
    chapterTitles: {
      1: '公关少妇', 2: '上海五日淫', 3: '少妇推销员',
      4: '淫辱少妇', 5: '放荡岁月', 6: '欲海无边'
    }
  },
  { id: 'feidu', file: 'feidu.txt', title: '废都', icon: '📘', chapterTitles: {} },
  { id: 'feidu-sex', file: 'feidu-sex.txt', title: '废都·情爱片段', icon: '❤️', chapterTitles: {} }
];

/* ---------- 工具 ---------- */
const $ = id => document.getElementById(id);
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

/* 阿拉伯数字 → 中文数字（1–9999） */
function cnNum(n) {
  const digit = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const unit = ['', '十', '百', '千'];
  if (!Number.isFinite(n) || n <= 0 || n >= 10000) return String(n);
  const s = String(Math.floor(n));
  let out = '';
  let pendingZero = false;
  for (let i = 0; i < s.length; i++) {
    const d = +s[i];
    const u = unit[s.length - 1 - i];
    if (d === 0) { pendingZero = true; continue; }
    if (pendingZero && out) out += '零';
    pendingZero = false;
    out += (d === 1 && u === '十' && i === 0 ? '' : digit[d]) + u;
  }
  return out;
}

/* ---------- 全局状态 ---------- */
const state = {
  books: [],
  texts: {},
  chapters: {},          // { bookId: chapters[] } 预解析
  currentBook: null,
  chapterList: [],
  chapterIndex: 0,
  fontSize: FONT_DEFAULT,
  fontFamily: 'serif',
  theme: 'light',
  searching: false,
  readerReady: false,
  view: 'book'            // 'book' | 'longreads'
};

/* ---------- 轻提示 ---------- */
let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 1600);
}

/* ---------- 加载遮罩 ---------- */
function showLoading(msg) {
  $('loadingText').textContent = msg || '正在加载…';
  $('loadingOverlay').classList.remove('hidden');
}
function setLoadingText(msg) {
  $('loadingText').textContent = msg;
}
function hideLoading() {
  $('loadingOverlay').classList.add('hidden');
}

/* ---------- Token ---------- */
function getToken() {
  try { return localStorage.getItem(KEYS.token) || ''; } catch (e) { return ''; }
}
function setToken(t) {
  try { localStorage.setItem(KEYS.token, t); } catch (e) { /* 隐私模式等 */ }
}

/* ---------- 主题（light → sepia → dark） ---------- */
function resolveInitialTheme() {
  let t = null;
  try { t = localStorage.getItem(KEYS.theme); } catch (e) { /* ignore */ }
  if (THEMES.indexOf(t) !== -1) return t;
  return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
}
function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.theme);
  const btn = $('themeToggle');
  if (btn) {
    const name = THEME_NAMES[state.theme] || '';
    btn.setAttribute('aria-label', `切换主题（当前：${name}）`);
    btn.title = `切换主题（当前：${name}）`;
  }
}
function cycleTheme() {
  const idx = THEMES.indexOf(state.theme);
  state.theme = THEMES[(idx + 1) % THEMES.length];
  try { localStorage.setItem(KEYS.theme, state.theme); } catch (e) { /* ignore */ }
  applyTheme();
  toast(`主题：${THEME_NAMES[state.theme]}`);
}

/* ---------- 字号 / 字体 ---------- */
function applyFontSize() {
  const body = $('chapterBody');
  if (body) body.style.fontSize = state.fontSize + 'px';
  /* 供 X 私密长文视图跟随同一字号 */
  document.documentElement.style.setProperty('--reader-fs', state.fontSize + 'px');
}
function changeFont(delta) {
  state.fontSize = clamp(state.fontSize + delta, FONT_MIN, FONT_MAX);
  try { localStorage.setItem(KEYS.font, String(state.fontSize)); } catch (e) { /* ignore */ }
  applyFontSize();
  toast(`字号 ${state.fontSize}px`);
}
function applyFontFamily() {
  document.documentElement.setAttribute('data-font', state.fontFamily);
  const btn = $('fontToggle');
  if (btn) {
    const isSerif = state.fontFamily === 'serif';
    btn.textContent = isSerif ? '宋' : '黑';
    btn.title = isSerif ? '当前宋体，点击切换黑体' : '当前黑体，点击切换宋体';
    btn.setAttribute('aria-label', btn.title);
  }
}
function toggleFontFamily() {
  state.fontFamily = state.fontFamily === 'serif' ? 'sans' : 'serif';
  try { localStorage.setItem(KEYS.fontFamily, state.fontFamily); } catch (e) { /* ignore */ }
  applyFontFamily();
  toast(`字体：${state.fontFamily === 'serif' ? '宋体' : '黑体'}`);
}

/* ---------- IndexedDB 缓存 ---------- */
let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    try {
      if (!('indexedDB' in window)) return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch (e) { resolve(null); }
  });
  return dbPromise;
}
async function cacheGet(key) {
  try {
    const db = await openDB();
    if (!db) return null;
    return await new Promise(resolve => {
      const r = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get(key);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => resolve(null);
    });
  } catch (e) { return null; }
}
async function cacheSet(key, value) {
  try {
    const db = await openDB();
    if (!db) return;
    await new Promise(resolve => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch (e) { /* 缓存失败不影响阅读 */ }
}
/* 退出登录时清除本地正文缓存 */
async function clearCache() {
  try {
    if (dbPromise) {
      const db = await dbPromise;
      if (db && typeof db.close === 'function') db.close();
      dbPromise = null;
    }
    if (!('indexedDB' in window)) return;
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try {
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = finish;
        req.onerror = finish;
        req.onblocked = finish;
      } catch (e) { finish(); }
      setTimeout(finish, 1000);   // 兜底，避免被其它标签页阻塞
    });
  } catch (e) { /* 清缓存失败不影响退出 */ }
}

/* ---------- GitHub API ---------- */
class GhError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'GhError';
    this.status = status;
  }
}
function ghMessage(status) {
  if (status === 401) return 'token 无效或已过期';
  if (status === 403) return '无权访问该仓库(token 未授权此仓库)';
  if (status === 404) return '仓库或文件不存在';
  return `GitHub 返回错误 ${status}`;
}
function contentsUrl(path) {
  return `${CONFIG.apiBase}/repos/${CONFIG.owner}/${CONFIG.repo}/contents/${path}?ref=${encodeURIComponent(CONFIG.branch)}`;
}
async function ghRequest(token, url, accept) {
  let res;
  try {
    res = await fetch(url, {
      headers: {
        'Accept': accept,
        'Authorization': `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28'
      }
    });
  } catch (e) {
    throw new GhError(0, '网络请求失败，请检查网络后重试');
  }
  if (!res.ok) throw new GhError(res.status, ghMessage(res.status));
  return res;
}
async function fetchListing(token) {
  const res = await ghRequest(token, contentsUrl(''), 'application/vnd.github+json');
  const data = await res.json();
  if (!Array.isArray(data)) throw new GhError(0, '目录数据格式异常');
  return data;
}
async function fetchText(token, file) {
  const res = await ghRequest(token, contentsUrl(file), 'application/vnd.github.raw+json');
  return await res.text();
}

/* ---------- 书单（books.json） ---------- */
function normalizeBook(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const file = typeof raw.file === 'string' ? raw.file.trim() : '';
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!id || !file || !title) return null;
  const ct = (raw.chapterTitles && typeof raw.chapterTitles === 'object' && !Array.isArray(raw.chapterTitles))
    ? raw.chapterTitles : {};
  const icon = (typeof raw.icon === 'string' && raw.icon.trim()) ? raw.icon.trim() : DEFAULT_ICON;
  return { id, file, title, icon, chapterTitles: ct };
}
function parseBooksJson(text) {
  try {
    const data = JSON.parse(text);
    const arr = data && Array.isArray(data.books) ? data.books : null;
    if (!arr) return null;
    const out = [];
    const seen = new Set();
    for (const raw of arr) {
      const b = normalizeBook(raw);
      if (b && !seen.has(b.id)) { seen.add(b.id); out.push(b); }
    }
    return out.length ? out : null;
  } catch (e) {
    return null;
  }
}

/* ---------- 书库加载（目录 + books.json + 缓存/并发拉取） ---------- */
async function loadLibrary(token) {
  /* 1. 目录（拿各文件 sha）；非鉴权错误时降级 */
  let listing = null;
  try {
    listing = await fetchListing(token);
  } catch (err) {
    if (err && (err.status === 401 || err.status === 403)) throw err;
    listing = null;
  }

  /* 2. 书单：仓库内 books.json 优先，失败回退内置 */
  let books = null;
  if (listing && listing.some(f => f && f.name === 'books.json')) {
    try {
      books = parseBooksJson(await fetchText(token, 'books.json'));
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) throw err;
    }
  }
  if (!books) books = BUILTIN_BOOKS;

  /* 3. 并发读取各书文本：sha 未变走 IndexedDB 缓存，否则 raw 拉取 */
  const shaOf = name => {
    const f = listing && listing.find(x => x && x.name === name);
    return (f && typeof f.sha === 'string') ? f.sha : null;
  };
  const texts = {};
  let done = 0;
  setLoadingText(`正在读取书库 0/${books.length}…`);
  await Promise.all(books.map(async book => {
    const sha = shaOf(book.file);
    let text = null;
    if (sha) {
      const cached = await cacheGet(book.file);
      if (cached && cached.sha === sha && typeof cached.text === 'string') text = cached.text;
    }
    if (text == null) {
      text = await fetchText(token, book.file);
      if (sha) await cacheSet(book.file, { sha, text });
    }
    texts[book.id] = text;
    done++;
    setLoadingText(`正在读取书库 ${done}/${books.length}…`);
  }));

  return { books, texts };
}

/* ---------- 章节解析 ----------
 * 1) 主规则：Chapter_N 标记（独立成行 / 行首 / 粘连在上一章正文末尾）
 * 2) 兜底：按「第X章/回/节」标题行分段
 * 3) 再兜底：整本当一章，标题为书名 */
function parseChapters(raw, book) {
  const text = String(raw || '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const titleMap = (book && book.chapterTitles) || {};

  const chaps = [];
  let current = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    /* 目录行：一行连写多个 Chapter_N，跳过 */
    if (/^(?:Chapter_\d+\s+)+Chapter_\d+$/.test(t)) continue;

    /* 行首 Chapter_N（独立成行，或后接正文） */
    const head = t.match(/^(Chapter_\d+)/);
    if (head) {
      if (current) chaps.push(current);
      const id = parseInt(head[1].slice(8), 10);
      current = { num: id, paras: [] };
      const rest = t.slice(head[1].length).trim();
      if (rest) current.paras.push(rest);
      continue;
    }

    /* 行尾粘连的 Chapter_N（正文… Chapter_6） */
    const tail = t.match(/^(.*?)(Chapter_\d+)\s*$/);
    if (tail && tail[1].trim()) {
      if (current) {
        current.paras.push(tail[1].trim());
        chaps.push(current);
      }
      const id = parseInt(tail[2].slice(8), 10);
      current = { num: id, paras: [] };
      continue;
    }

    if (current) current.paras.push(t);
  }
  if (current) chaps.push(current);

  if (chaps.length) {
    chaps.sort((a, b) => a.num - b.num);
    return chaps.map(c => {
      const t = titleMap[c.num];
      return {
        id: c.num,
        title: t ? `第${cnNum(c.num)}章 ${t}` : `第${cnNum(c.num)}章`,
        paras: c.paras
      };
    });
  }

  /* 兜底 1：按「第X章/回/节」标题行分段 */
  const chaps2 = [];
  let cur2 = null;
  let loose = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.length <= 30 && HEADING_RE.test(t)) {
      if (cur2) chaps2.push(cur2);
      cur2 = { title: t, paras: [] };
      continue;
    }
    if (!cur2) {
      cur2 = { title: (book && book.title) || '正文', paras: [] };
      loose = true;
    }
    cur2.paras.push(t);
  }
  if (cur2) chaps2.push(cur2);
  if (chaps2.length && (chaps2.length > 1 || !loose)) {
    return chaps2.map((c, i) => ({ id: i + 1, title: c.title, paras: c.paras }));
  }

  /* 兜底 2：整本一章 */
  const paras = lines.map(l => l.trim()).filter(Boolean);
  if (!paras.length) return [];
  return [{ id: 1, title: (book && book.title) || '正文', paras }];
}

/* ---------- 目录渲染 ---------- */
function renderToc() {
  const list = $('tocList');
  list.replaceChildren();
  state.chapterList.forEach((c, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toc-item';
    btn.textContent = c.title;
    btn.title = c.title;
    btn.addEventListener('click', () => goTo(i));
    list.appendChild(btn);
  });
}

/* ---------- 滚动位置记忆 ---------- */
function readScrollMap() {
  try {
    const o = JSON.parse(localStorage.getItem(KEYS.scroll) || '{}');
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
  } catch (e) { return {}; }
}
function saveScroll() {
  if (!state.currentBook) return;
  const content = document.querySelector('.content');
  if (!content) return;
  const map = readScrollMap();
  const bid = state.currentBook.id;
  if (!map[bid] || typeof map[bid] !== 'object') map[bid] = {};
  map[bid][String(state.chapterIndex)] = Math.max(0, Math.round(content.scrollTop));
  try { localStorage.setItem(KEYS.scroll, JSON.stringify(map)); } catch (e) { /* ignore */ }
}
function getSavedScroll(index) {
  if (!state.currentBook) return 0;
  const map = readScrollMap();
  const perBook = map[state.currentBook.id];
  const v = perBook && typeof perBook === 'object' ? perBook[String(index)] : null;
  return (typeof v === 'number' && v >= 0) ? v : 0;
}

/* ---------- 正文高亮（纯 DOM，无 innerHTML） ---------- */
function appendHighlighted(el, text, query) {
  const needle = String(query || '').toLowerCase();
  if (!needle) { el.appendChild(document.createTextNode(text)); return; }
  const lower = text.toLowerCase();
  let pos = 0;
  let at = lower.indexOf(needle);
  while (at !== -1) {
    if (at > pos) el.appendChild(document.createTextNode(text.slice(pos, at)));
    const mark = document.createElement('mark');
    mark.className = 'hl';
    mark.textContent = text.slice(at, at + needle.length);
    el.appendChild(mark);
    pos = at + needle.length;
    at = lower.indexOf(needle, pos);
  }
  if (pos < text.length) el.appendChild(document.createTextNode(text.slice(pos)));
}

/* ---------- 搜索面板退出 ----------
 * 会同时取消未触发的防抖任务，避免"退出后搜索面板复活"；
 * 若此前正处于搜索结果视图，则把正文滚动回该章之前的位置。 */
function exitSearch(opts) {
  const clearInput = !opts || opts.clearInput !== false;
  const wasSearching = state.searching;
  clearTimeout(searchTimer);
  searchTimer = null;
  state.searching = false;

  const box = $('searchResult');
  if (box) {
    box.classList.add('hidden');
    box.replaceChildren();
  }
  const body = $('chapterBody');
  const lv = $('longreadsView');
  if (state.view === 'longreads') {
    if (body) body.classList.add('hidden');
    if (lv) lv.classList.remove('hidden');
  } else {
    if (lv) lv.classList.add('hidden');
    if (body) body.classList.remove('hidden');
  }
  if (clearInput) {
    const input = $('searchInput');
    if (input) input.value = '';
  }
  if (wasSearching) {
    const content = document.querySelector('.content');
    if (state.view === 'longreads') {
      if (content && window.LongReads) content.scrollTop = window.LongReads.savedScroll();
    } else if (content && state.currentBook && state.chapterList.length) {
      content.scrollTop = getSavedScroll(state.chapterIndex);
    }
  }
}

/* ---------- 章节渲染 ---------- */
function renderChapter(i, opts) {
  const o = opts || {};
  const total = state.chapterList.length;
  if (i < 0 || i >= total || !state.currentBook) return;

  if (!o.skipSave && !state.searching) saveScroll();
  state.chapterIndex = i;
  try { localStorage.setItem(KEYS.chapter + '_' + state.currentBook.id, String(i)); } catch (e) { /* ignore */ }

  const chapter = state.chapterList[i];
  $('chapterTitle').textContent = chapter.title;

  /* 正文 */
  const body = $('chapterBody');
  body.replaceChildren();
  const h2 = document.createElement('h2');
  h2.textContent = chapter.title;
  body.appendChild(h2);
  const paraEls = new Array(chapter.paras.length);
  chapter.paras.forEach((p, pi) => {
    if (SEP_RE.test(p)) {
      const br = document.createElement('div');
      br.className = 'chapter-break';
      br.textContent = '✦ ✦ ✦';
      body.appendChild(br);
      return;
    }
    const el = document.createElement('p');
    if (o.highlight) appendHighlighted(el, p, o.highlight);
    else el.textContent = p;
    body.appendChild(el);
    paraEls[pi] = el;
  });

  /* 目录高亮 + 激活项滚入可视区 */
  const items = $('tocList').querySelectorAll('.toc-item');
  items.forEach((el, idx) => {
    const on = idx === i;
    el.classList.toggle('active', on);
    if (on) el.setAttribute('aria-current', 'true'); else el.removeAttribute('aria-current');
  });
  const activeEl = items[i];
  if (activeEl && typeof activeEl.scrollIntoView === 'function') {
    activeEl.scrollIntoView({ block: 'nearest' });
  }

  /* 上/下章按钮状态 */
  $('prevChapter').disabled = (i === 0);
  $('nextChapter').disabled = (i === total - 1);

  /* 退出搜索视图（若有） */
  exitSearch({ clearInput: true });

  /* 滚动定位：搜索命中段 > 指定位置 > 章节记忆 > 顶部 */
  const content = document.querySelector('.content');
  if (o.jumpPara != null && paraEls[o.jumpPara]) {
    paraEls[o.jumpPara].scrollIntoView({ block: 'center' });
  } else if (o.scrollTop != null) {
    content.scrollTop = o.scrollTop;
  } else {
    content.scrollTop = getSavedScroll(i);
  }

  updateProgress();
}

function updateProgress() {
  const total = state.chapterList.length;
  const idx = state.chapterIndex;
  const pct = total ? Math.round(((idx + 1) / total) * 100) : 0;
  $('progressHint').textContent = `第 ${idx + 1} / ${total} 章 · ${pct}%`;
}

/* ---------- 翻章 ---------- */
function goTo(i) {
  if (i < 0 || i >= state.chapterList.length) return;
  renderChapter(i);
  closeSidebar();
}
function nextChapter() {
  if (state.view === 'longreads') { if (window.LongReads) window.LongReads.step(1); return; }
  goTo(state.chapterIndex + 1);
}
function prevChapter() {
  if (state.view === 'longreads') { if (window.LongReads) window.LongReads.step(-1); return; }
  goTo(state.chapterIndex - 1);
}

/* ---------- 切换书籍 ---------- */
function getBookProgress(book) {
  try {
    const raw = localStorage.getItem(KEYS.chapter + '_' + book.id);
    if (raw == null) return '';
    const total = (state.chapters[book.id] || []).length;
    if (!total) return '';
    const idx = clamp(parseInt(raw, 10) || 0, 0, total - 1);
    return `${idx + 1}/${total}`;
  } catch (e) { return ''; }
}
function updateActiveBookItem() {
  const id = state.view === 'longreads' ? LONGREADS_ENTRY.id : (state.currentBook ? state.currentBook.id : null);
  const items = $('bookDropdownList').querySelectorAll('.book-dropdown-item');
  items.forEach(el => {
    const on = el.dataset.id === id;
    el.classList.toggle('active', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}
function refreshBookProgress() {
  const items = $('bookDropdownList').querySelectorAll('.book-dropdown-item');
  items.forEach(el => {
    const book = state.books.find(b => b.id === el.dataset.id);
    const txt = book ? getBookProgress(book) : '';
    let span = el.querySelector('.book-progress');
    if (!txt) { if (span) span.remove(); return; }
    if (!span) {
      span = document.createElement('span');
      span.className = 'book-progress';
      el.appendChild(span);
    }
    span.textContent = txt;
  });
}
function renderBookList() {
  const list = $('bookDropdownList');
  list.replaceChildren();
  const entries = state.books.concat([LONGREADS_ENTRY]);
  entries.forEach(book => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'book-dropdown-item';
    if (book.type === 'longreads') item.classList.add('book-dropdown-extra');
    item.dataset.id = book.id;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', 'false');

    const icon = document.createElement('span');
    icon.className = 'book-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = book.icon || DEFAULT_ICON;

    const name = document.createElement('span');
    name.className = 'book-name';
    name.textContent = book.title;

    item.append(icon, name);
    const prog = book.type === 'longreads' ? '' : getBookProgress(book);
    if (prog) {
      const s = document.createElement('span');
      s.className = 'book-progress';
      s.textContent = prog;
      item.appendChild(s);
    }
    item.addEventListener('click', () => {
      closeBookDropdown();
      if (book.type === 'longreads') { openLongreads(); return; }
      if (state.view === 'book' && state.currentBook && book.id === state.currentBook.id) return;
      loadBook(book);
    });
    list.appendChild(item);
  });
  updateActiveBookItem();
}

/* ---------- X 私密长文（书单中的特殊入口） ---------- */
async function openLongreads() {
  if (!window.LongReads) { toast('长文模块未加载'); return; }
  if (state.view === 'longreads') {
    /* 已在长文视图：再次点击回到长文目录（若正在搜索先退出搜索） */
    closeBookDropdown();
    closeSidebar();
    if (state.searching) exitSearch({ clearInput: true });
    await window.LongReads.open(getToken());
    updateActiveBookItem();
    return;
  }
  if (state.currentBook && !state.searching) saveScroll();   // 先保存当前书的阅读位置
  exitSearch({ clearInput: true });
  state.view = 'longreads';
  $('bookSelectLabel').textContent = `${LONGREADS_ENTRY.icon} ${LONGREADS_ENTRY.title}`;
  $('bookSelect').title = `切换书籍（当前：${LONGREADS_ENTRY.title}）`;
  $('chapterBody').classList.add('hidden');
  $('longreadsView').classList.remove('hidden');
  updateActiveBookItem();
  closeBookDropdown();
  closeSidebar();
  await window.LongReads.open(getToken());
}

function loadBook(book) {
  if (!book) return false;
  const rawText = state.texts[book.id];
  const chapters = state.chapters[book.id] || parseChapters(rawText || '', book);
  if (!chapters || !chapters.length) {
    toast(`《${book.title}》内容为空，无法打开`);
    return false;
  }
  /* 从 X 私密长文切回书：不把长文视图的滚动位置写进书的位置记忆 */
  if (state.view !== 'longreads' && state.currentBook && !state.searching) saveScroll();
  if (state.view === 'longreads') {
    if (window.LongReads) window.LongReads.deactivate();
    state.view = 'book';
    const lv = $('longreadsView');
    if (lv) lv.classList.add('hidden');
    $('chapterBody').classList.remove('hidden');
  }

  state.currentBook = book;
  state.chapters[book.id] = chapters;
  state.chapterList = chapters;

  $('bookSelectLabel').textContent = `${book.icon || DEFAULT_ICON} ${book.title}`;
  $('bookSelect').title = `切换书籍（当前：${book.title}）`;
  updateActiveBookItem();
  exitSearch({ clearInput: true });
  renderToc();

  let saved = 0;
  try { saved = parseInt(localStorage.getItem(KEYS.chapter + '_' + book.id) || '0', 10) || 0; } catch (e) { saved = 0; }
  renderChapter(clamp(saved, 0, chapters.length - 1), { skipSave: true });
  closeSidebar();
  closeBookDropdown();
  return true;
}

/* ---------- 书切换下拉 ---------- */
function isBookDropdownOpen() {
  return !$('bookDropdown').classList.contains('hidden');
}
function openBookDropdown() {
  refreshBookProgress();
  $('bookSelect').classList.add('open');
  $('bookSelect').setAttribute('aria-expanded', 'true');
  $('bookDropdown').classList.remove('hidden');
}
function closeBookDropdown() {
  const dd = $('bookDropdown');
  if (!dd) return;
  $('bookSelect').classList.remove('open');
  $('bookSelect').setAttribute('aria-expanded', 'false');
  dd.classList.add('hidden');
}
function setupBookSelect() {
  const btn = $('bookSelect');
  const list = $('bookDropdownList');

  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (isBookDropdownOpen()) closeBookDropdown(); else openBookDropdown();
  });
  btn.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!isBookDropdownOpen()) openBookDropdown();
      const first = list.querySelector('.book-dropdown-item');
      if (first) first.focus();
    }
  });
  list.addEventListener('keydown', e => {
    const items = Array.from(list.querySelectorAll('.book-dropdown-item'));
    const idx = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); (items[Math.min(idx + 1, items.length - 1)] || btn).focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (idx <= 0) btn.focus(); else items[idx - 1].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeBookDropdown(); btn.focus(); }
    else if (e.key === 'Tab') { closeBookDropdown(); }
  });
  /* 点击外部关闭 */
  document.addEventListener('click', e => {
    if (isBookDropdownOpen() && !(e.target && e.target.closest && e.target.closest('.book-switch'))) {
      closeBookDropdown();
    }
  });
}

/* ---------- 移动端抽屉 ---------- */
function isSidebarOpen() { return $('sidebar').classList.contains('open'); }
function openSidebar() {
  $('sidebar').classList.add('open');
  $('sidebarBackdrop').classList.add('show');
  $('menuBtn').setAttribute('aria-expanded', 'true');
}
function closeSidebar() {
  $('sidebar').classList.remove('open');
  $('sidebarBackdrop').classList.remove('show');
  $('menuBtn').setAttribute('aria-expanded', 'false');
}
function setupSidebar() {
  $('menuBtn').addEventListener('click', () => { if (isSidebarOpen()) closeSidebar(); else openSidebar(); });
  $('sidebarBackdrop').addEventListener('click', closeSidebar);
}

/* ---------- 全文搜索 ---------- */
let searchTimer = null;

function countHits(text, needle) {
  let count = 0;
  let from = 0;
  if (!needle) return 0;
  while ((from = text.indexOf(needle, from)) !== -1) {
    count++;
    from += needle.length;
  }
  return count;
}

function doSearch(rawQuery) {
  const q = String(rawQuery || '').trim();
  if (state.view === 'longreads') {
    if (window.LongReads) window.LongReads.search(q);
    return;
  }
  if (!q || !state.chapterList.length) { exitSearch({ clearInput: false }); return; }
  const needle = q.toLowerCase();
  /* 进入搜索视图前，先记住当前章的阅读位置，退出搜索后可恢复 */
  if (!state.searching) saveScroll();

  const hits = [];
  let total = 0;
  let chapterHits = 0;
  state.chapterList.forEach((c, ci) => {
    let chapTotal = 0;
    c.paras.forEach((p, pi) => {
      if (SEP_RE.test(p)) return;
      const n = countHits(p.toLowerCase(), needle);
      if (n > 0) {
        chapTotal += n;
        hits.push({ ci, pi, text: p, count: n, title: c.title });
      }
    });
    if (chapTotal > 0) { total += chapTotal; chapterHits++; }
  });

  const box = $('searchResult');
  box.replaceChildren();

  /* 面板头部：统计 + 返回正文 */
  const head = document.createElement('div');
  head.className = 'search-head';
  const h3 = document.createElement('h3');
  h3.textContent = hits.length ? `找到 ${total} 处 · 共 ${chapterHits} 章` : `未找到「${q}」`;
  const back = document.createElement('button');
  back.type = 'button';
  back.id = 'searchBack';
  back.className = 'btn-mini';
  back.textContent = '← 返回正文';
  back.addEventListener('click', () => exitSearch({ clearInput: true }));
  head.append(h3, back);
  box.appendChild(head);

  /* 命中列表（每条 = 一个命中段落） */
  hits.slice(0, MAX_SEARCH_HITS).forEach(hit => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'search-hit';

    const chap = document.createElement('span');
    chap.className = 'hit-chapter';
    chap.textContent = hit.title;
    item.appendChild(chap);
    if (hit.count > 1) {
      const cnt = document.createElement('span');
      cnt.className = 'hit-count';
      cnt.textContent = ` · ${hit.count} 处`;
      item.appendChild(cnt);
    }
    item.appendChild(document.createElement('br'));

    const lower = hit.text.toLowerCase();
    const at = lower.indexOf(needle);
    const start = Math.max(0, at - 20);
    const end = Math.min(hit.text.length, at + needle.length + 60);
    const excerpt = (start > 0 ? '…' : '') + hit.text.slice(start, end) + (end < hit.text.length ? '…' : '');
    appendHighlighted(item, excerpt, q);

    item.addEventListener('click', () => openHit(hit.ci, hit.pi, q));
    box.appendChild(item);
  });
  if (hits.length > MAX_SEARCH_HITS) {
    const more = document.createElement('p');
    more.className = 'search-more';
    more.textContent = `… 仅显示前 ${MAX_SEARCH_HITS} 条，共 ${hits.length} 条，请细化搜索词`;
    box.appendChild(more);
  }

  state.searching = true;
  $('chapterBody').classList.add('hidden');
  box.classList.remove('hidden');
  const content = document.querySelector('.content');
  if (content) content.scrollTop = 0;
}

function openHit(ci, pi, q) {
  if (ci < 0 || ci >= state.chapterList.length) return;
  exitSearch({ clearInput: true });
  renderChapter(ci, { highlight: q, jumpPara: pi, skipSave: true });
  closeSidebar();
}

function setupSearch() {
  const input = $('searchInput');
  let composing = false;

  const schedule = () => {
    clearTimeout(searchTimer);
    const q = input.value.trim();
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (input.value.trim() !== q) return;   // 期间输入已变，丢弃过期任务
      if (q) doSearch(q);
      else exitSearch({ clearInput: false });
    }, 300);
  };

  /* 中文输入法组合期间不触发搜索 */
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; schedule(); });
  input.addEventListener('input', e => {
    if (composing || (e && e.isComposing)) return;
    schedule();
  });
}

/* ---------- 键盘快捷键 ---------- */
function setupKeyboard() {
  document.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target;
    const inField = !!(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));

    if (e.key === 'Escape') {
      if (isBookDropdownOpen()) { closeBookDropdown(); return; }
      if (isSidebarOpen()) { closeSidebar(); return; }
      if (state.searching) {
        exitSearch({ clearInput: true });
        if (target && target.id === 'searchInput' && typeof target.blur === 'function') target.blur();
        return;
      }
      if (inField && typeof target.blur === 'function') target.blur();
      return;
    }
    if (inField || !state.readerReady) return;

    if (e.key === 'ArrowRight') { e.preventDefault(); nextChapter(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); prevChapter(); }
    else if (e.key === '/') {
      e.preventDefault();
      if (window.innerWidth < 768) openSidebar();
      const input = $('searchInput');
      input.focus();
      if (typeof input.select === 'function') input.select();
    } else if (e.key === 't' || e.key === 'T') {
      cycleTheme();
    }
  });
}

/* ---------- 移动端左右滑动翻章 ---------- */
function setupSwipe() {
  const content = document.querySelector('.content');
  let sx = 0, sy = 0, tracking = false;
  content.addEventListener('touchstart', e => {
    if (e.touches && e.touches.length === 1) {
      tracking = true;
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
    } else {
      tracking = false;
    }
  }, { passive: true });
  content.addEventListener('touchend', e => {
    if (!tracking || !e.changedTouches || !e.changedTouches.length) { tracking = false; return; }
    tracking = false;
    const dx = e.changedTouches[0].clientX - sx;
    const dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) >= 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (state.searching) return;
      if (dx < 0) nextChapter(); else prevChapter();
    }
  }, { passive: true });
  content.addEventListener('touchcancel', () => { tracking = false; }, { passive: true });
}

/* ---------- 解锁流程 ---------- */
let unlocking = false;
async function unlock(token) {
  if (unlocking) return;   // 防止连续点击/回车造成并发加载
  unlocking = true;
  try {
    showLoading('正在验证密钥并读取书库…');
    const { books, texts } = await loadLibrary(token);

    state.books = books;
    state.texts = texts;
    state.chapters = {};
    for (const b of books) {
      state.chapters[b.id] = parseChapters(texts[b.id] || '', b);
    }
    /* 第一本非空的书作为默认打开目标；全为空则报错停留在锁屏 */
    const first = books.find(b => (state.chapters[b.id] || []).length > 0);
    if (!first) throw new GhError(0, '书库中没有任何可阅读的内容');

    setToken(token);
    hideLoading();
    $('authError').textContent = '';
    $('authOverlay').classList.add('hidden');
    $('reader').classList.remove('hidden');
    state.readerReady = true;

    renderBookList();
    loadBook(first);
  } catch (err) {
    hideLoading();
    state.readerReady = false;
    /* token 失效则清除，避免刷新后反复失败 */
    if (err && err.status === 401) {
      try { localStorage.removeItem(KEYS.token); } catch (e) { /* ignore */ }
    }
    $('authError').textContent = '❌ ' + (err && err.message ? err.message : '未知错误');
  } finally {
    unlocking = false;
  }
}

/* ---------- 初始化 ---------- */
function init() {
  /* 偏好：主题 / 字号 / 字体 */
  state.theme = resolveInitialTheme();
  applyTheme();

  let fs = NaN;
  try { fs = parseInt(localStorage.getItem(KEYS.font) || '', 10); } catch (e) { fs = NaN; }
  state.fontSize = clamp(Number.isFinite(fs) ? fs : FONT_DEFAULT, FONT_MIN, FONT_MAX);
  applyFontSize();

  let ff = 'serif';
  try { ff = localStorage.getItem(KEYS.fontFamily) === 'sans' ? 'sans' : 'serif'; } catch (e) { ff = 'serif'; }
  state.fontFamily = ff;
  applyFontFamily();

  /* 事件绑定 */
  $('fontPlus').addEventListener('click', () => changeFont(1));
  $('fontMinus').addEventListener('click', () => changeFont(-1));
  $('fontToggle').addEventListener('click', toggleFontFamily);
  $('themeToggle').addEventListener('click', cycleTheme);
  $('nextChapter').addEventListener('click', nextChapter);
  $('prevChapter').addEventListener('click', prevChapter);

  setupSearch();
  setupSidebar();
  setupBookSelect();
  setupKeyboard();
  setupSwipe();

  $('authBtn').addEventListener('click', () => {
    const t = $('tokenInput').value.trim();
    if (!t) { $('authError').textContent = '❌ 请输入 token'; return; }
    $('authError').textContent = '';
    unlock(t);
  });
  $('tokenInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') $('authBtn').click();
  });
  $('logoutBtn').addEventListener('click', async () => {
    try { localStorage.removeItem(KEYS.token); } catch (e) { /* ignore */ }
    await clearCache();
    location.reload();
  });

  /* 离开/刷新页面前保存当前滚动位置 */
  window.addEventListener('pagehide', () => {
    if (!state.readerReady) return;
    if (state.view === 'longreads') {
      if (window.LongReads) window.LongReads.persistScroll();
      return;
    }
    if (!state.searching) saveScroll();
  });

  /* 已有 token 自动解锁 */
  const savedToken = getToken();
  if (savedToken) unlock(savedToken);
}

document.addEventListener('DOMContentLoaded', init);
