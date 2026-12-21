/* ============================================================
 * 1024 私人阅读器 · X 私密长文（X 私密长文）
 * 数据：私有仓库 yun-ai-base/book-1024 的 longreads/*.json（与书籍同库，需 token）
 * 图片：longreads/assets/img/*，经 GitHub API 带 token 拉取为 Blob URL（不外链公开站）
 * 入口：书单里的「X 私密长文」（app.js 调用 LongReads.open）
 * 依赖 app.js 的全局能力：$ / toast / state / getToken / ghRequest / GhError /
 *   cacheGet / cacheSet / countHits / appendHighlighted / exitSearch / closeSidebar /
 *   updateActiveBookItem
 * 所有内容（标题、正文、搜索词、链接文案）均用 textContent / DOM API 构建，不使用 innerHTML
 * ============================================================ */
(function () {
  'use strict';

  const CFG = {
    owner: 'yun-ai-base',
    repo: 'book-1024',          // 私密长文与书籍同放私有仓库（需 token）
    branch: 'main',
    dir: 'longreads',           // 目录 longreads/*.json，图片 longreads/assets/img/*
    scrollKey: 'bk1024_xlr_scroll'
  };
  const MAX_HITS = 60;
  const MEDIA_RE = /^[A-Za-z0-9_-]+$/;

  /* 模块内部状态 */
  const xlr = {
    loaded: false,
    loading: false,
    articles: [],
    view: 'catalog',        // 'catalog' | 'article'
    index: -1,
    secEls: [],             // 分节元素（0 = 引言）
    secUnits: [],           // 每节的可搜索文本单元 [{text, el}]
    savedBeforeSearch: 0,
    searchActive: false,
    lastToc: -1,            // 上次高亮的侧栏项索引（避免重复 DOM 操作）
    pinToc: -1,             // 搜索跳转后短暂锁定侧栏高亮
    lastError: '',          // 最近一次加载失败原因
    token: ''               // 当前 token（私有图片经 GitHub API 拉取用）
  };

  /* ---------- 小工具 ---------- */
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function isHttpUrl(u) { return typeof u === 'string' && /^https?:\/\//i.test(u); }
  function link(text, url) {
    const a = document.createElement('a');
    a.textContent = String(text == null ? '' : text);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }
  function safeAssetPath(path) {
    /* 只允许仓库内相对资源路径，拒绝 javascript:/data: 或 .. 穿越 */
    if (typeof path !== 'string' || !path) return '';
    if (!/^[A-Za-z0-9_\-./]+$/.test(path) || path.indexOf('..') !== -1) return '';
    return path.replace(/^\/+/, '');
  }

  /* ---------- 私有图片：带 token 经 GitHub API 拉取 → Blob URL ---------- */
  const imgUrls = new Map();          // path -> objectURL（会话内缓存）
  const IMG_TTL = 7 * 24 * 3600 * 1000;

  async function getImageUrl(path) {
    const p = safeAssetPath(path);
    if (!p) throw new Error('bad image path');
    if (imgUrls.has(p)) return imgUrls.get(p);
    const key = 'xlr-img:' + p;
    let blob = null;
    const cached = await cacheGet(key);
    if (cached && cached.blob && typeof cached.ts === 'number' && (Date.now() - cached.ts) < IMG_TTL) blob = cached.blob;
    if (!blob) {
      const res = await ghRequest(xlr.token, apiUrl(CFG.dir + '/' + p), 'application/vnd.github.raw');
      blob = await res.blob();
      if (!blob || !blob.size) throw new Error('empty image');
      await cacheSet(key, { ts: Date.now(), blob: blob });
    }
    const url = URL.createObjectURL(blob);
    imgUrls.set(p, url);
    return url;
  }

  /* 渲染完成后把带 data-xl 路径的图片逐个换成 Blob URL；失败则隐藏该图 */
  function hydrateImages(root) {
    root.querySelectorAll('img[data-xl]').forEach(img => {
      getImageUrl(img.getAttribute('data-xl')).then(url => {
        img.src = url;
        img.classList.add('xlr-img-ok');
      }).catch(() => {
        img.classList.add('xlr-img-failed');
        const host = img.closest('figure, .xlr-cover-wrap');
        if (host) host.classList.add('xlr-img-missing');
      });
    });
  }
  function apiUrl(path) {
    return `https://api.github.com/repos/${CFG.owner}/${CFG.repo}/contents/${path}?ref=${encodeURIComponent(CFG.branch)}`;
  }
  function contentEl() { return document.querySelector('.content'); }
  function toolbarEl() { return document.querySelector('.toolbar'); }
  function setNav(opts) {
    $('chapterTitle').textContent = opts.title;
    $('prevChapter').disabled = !!opts.prevDisabled;
    $('nextChapter').disabled = !!opts.nextDisabled;
    $('progressHint').textContent = opts.progress || '';
  }

  /* ---------- 文本工具 ---------- */
  function runsText(runs) {
    let s = '';
    if (Array.isArray(runs)) {
      runs.forEach(r => { if (r && typeof r.t === 'string') s += r.t; });
    }
    return s;
  }
  function appendRuns(parent, runs) {
    if (!Array.isArray(runs)) return '';
    let s = '';
    runs.forEach(r => {
      if (!r) return;
      const t = typeof r.t === 'string' ? r.t : '';
      s += t;
      if (r.b) {
        const st = document.createElement('strong');
        st.textContent = t;
        parent.appendChild(st);
      } else {
        parent.appendChild(document.createTextNode(t));
      }
    });
    return s;
  }
  /* 与渲染保持一致的"可搜索文本单元"清单（p / 图片说明 / 列表项） */
  function collectBlockTexts(blocks) {
    const out = [];
    (Array.isArray(blocks) ? blocks : []).forEach(b => {
      if (!b) return;
      if (b.type === 'p') out.push(runsText(b.runs));
      else if (b.type === 'img') {
        const mid = String(b.mediaId || '');
        if (MEDIA_RE.test(mid) && typeof b.caption === 'string' && b.caption) out.push(b.caption);
      } else if (b.type === 'ul' || b.type === 'ol') {
        (Array.isArray(b.items) ? b.items : []).forEach(it => {
          out.push(Array.isArray(it) ? runsText(it) : (it && typeof it.t === 'string' ? it.t : ''));
        });
      }
    });
    return out;
  }
  function articleStats(a) {
    const secs = Array.isArray(a.sections) ? a.sections : [];
    const intro = Array.isArray(a.intro) ? a.intro : [];
    let imgs = 0;
    let chars = 0;
    const addText = s => { if (typeof s === 'string') chars += s.replace(/\s+/g, '').length; };
    const walk = blocks => {
      (Array.isArray(blocks) ? blocks : []).forEach(b => {
        if (!b) return;
        if (b.type === 'img') {
          const mid = String(b.mediaId || '');
          if (MEDIA_RE.test(mid)) { imgs++; addText(b.caption || ''); }
        } else if (b.type === 'p') {
          addText(runsText(b.runs));
        } else if (b.type === 'ul' || b.type === 'ol') {
          (Array.isArray(b.items) ? b.items : []).forEach(it => addText(Array.isArray(it) ? runsText(it) : (it && it.t)));
        }
      });
    };
    walk(intro);
    secs.forEach(s => walk(s && s.blocks));
    return { sections: secs.length, images: imgs, chars: chars };
  }

  /* ---------- 滚动记忆（按 slug） ---------- */
  function readScrollMap() {
    try {
      const o = JSON.parse(localStorage.getItem(CFG.scrollKey) || '{}');
      return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
    } catch (e) { return {}; }
  }
  function getArticleScroll(slug) {
    const map = readScrollMap();
    const v = map[slug];
    return (typeof v === 'number' && v >= 0) ? v : 0;
  }
  function persistScroll() {
    if (xlr.view !== 'article' || xlr.index < 0) return;
    const a = xlr.articles[xlr.index];
    const content = contentEl();
    if (!a || !content) return;
    /* 搜索面板显示时 .content 的滚动是搜索结果的，不能写进阅读位置 */
    const top = state.searching ? (xlr.savedBeforeSearch || 0) : content.scrollTop;
    try {
      const map = readScrollMap();
      map[a.slug] = Math.max(0, Math.round(top));
      localStorage.setItem(CFG.scrollKey, JSON.stringify(map));
    } catch (e) { /* ignore */ }
  }
  let persistTimer = 0;
  function schedulePersist() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistScroll, 300);
  }

  /* ---------- 数据加载 ---------- */
  async function fetchArticleFiles(token) {
    let res;
    try {
      res = await ghRequest(token, apiUrl(CFG.dir), 'application/vnd.github+json');
    } catch (err) {
      if (err && err.status === 404) return [];   // 私有仓库尚无 longreads/ 目录 → 空态
      throw err;
    }
    const data = await res.json();
    if (!Array.isArray(data)) throw new GhError(0, '目录数据格式异常');
    return data.filter(f => f && typeof f.name === 'string' && /\.json$/i.test(f.name));
  }
  async function fetchArticleRaw(token, name) {
    const res = await ghRequest(token, apiUrl(`${CFG.dir}/${name}`), 'application/vnd.github.raw+json');
    return await res.text();
  }
  function collectedTime(a) {
    const v = Date.parse(String((a && a.collected) || ''));
    return Number.isFinite(v) ? v : -Infinity;
  }
  async function loadArticles(token) {
    const files = await fetchArticleFiles(token);
    const texts = {};
    await Promise.all(files.map(async f => {
      const cacheKey = 'xlr:' + f.name;
      let text = null;
      if (f.sha) {
        const cached = await cacheGet(cacheKey);
        if (cached && cached.sha === f.sha && typeof cached.text === 'string') text = cached.text;
      }
      if (text == null) {
        text = await fetchArticleRaw(token, f.name);
        if (f.sha) await cacheSet(cacheKey, { sha: f.sha, text });
      }
      texts[f.name] = text;
    }));
    const out = [];
    files.forEach(f => {
      let a = null;
      try { a = JSON.parse(texts[f.name]); } catch (e) { a = null; }
      if (!a || typeof a !== 'object' || typeof a.title !== 'string') return;
      a.__file = f.name;
      a.slug = (typeof a.slug === 'string' && a.slug) ? a.slug : f.name.replace(/\.json$/i, '');
      out.push(a);
    });
    out.sort((a, b) => (collectedTime(b) - collectedTime(a)) || String(a.slug).localeCompare(String(b.slug)));
    return out;
  }

  /* ---------- 加载态 / 错误态 ---------- */
  function showLoadingState() {
    const root = $('longreadsView');
    root.replaceChildren();
    const box = el('div', 'xlr-state xlr-loading');
    box.appendChild(el('div', 'xlr-spinner'));
    box.appendChild(el('p', 'xlr-state-text', '正在读取 X 私密长文…'));
    root.appendChild(box);
    $('tocList').replaceChildren();
    setNav({ title: 'X 私密长文 · 收藏的长文', prevDisabled: true, nextDisabled: true, progress: '正在加载…' });
    const c = contentEl(); if (c) c.scrollTop = 0;
  }
  function showErrorState(msg) {
    xlr.lastError = msg || '';
    const root = $('longreadsView');
    root.replaceChildren();
    const box = el('div', 'xlr-state xlr-error');
    box.appendChild(el('p', 'xlr-state-title', 'X 私密长文加载失败'));
    box.appendChild(el('p', 'xlr-state-text', msg || '无法读取长文数据'));
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'xlr-retry';
    retry.textContent = '重试';
    retry.addEventListener('click', () => { if (!xlr.loading) reload(getToken()); });
    box.appendChild(retry);
    root.appendChild(box);
    $('tocList').replaceChildren();
    setNav({ title: 'X 私密长文 · 收藏的长文', prevDisabled: true, nextDisabled: true, progress: '加载失败' });
    const c = contentEl(); if (c) c.scrollTop = 0;
  }

  async function reload(token) {
    if (xlr.loading) return;
    xlr.token = token || '';
    xlr.loading = true;
    showLoadingState();
    try {
      const articles = await loadArticles(token);
      xlr.articles = articles;
      xlr.loaded = true;
      xlr.loading = false;
      if (state.view === 'longreads' && !state.searching) showCatalog();
    } catch (err) {
      xlr.loading = false;
      xlr.lastError = (err && err.message) ? err.message : '未知错误';
      if (state.view === 'longreads' && !state.searching) {
        showErrorState(xlr.lastError);
      }
    }
  }

  /* 后台静默刷新（已有数据时）：新收录的长文能立即出现 */
  async function refreshQuietly(token) {
    try {
      const articles = await loadArticles(token);
      if (JSON.stringify(articles) === JSON.stringify(xlr.articles)) return;
      if (xlr.view === 'article') {
        /* 文章阅读中：按 slug 重新定位索引，不重绘当前文章，避免错位 */
        const cur = xlr.articles[xlr.index];
        const slug = cur ? cur.slug : null;
        xlr.articles = articles;
        const ni = slug ? articles.findIndex(a => a.slug === slug) : -1;
        xlr.index = ni >= 0 ? ni : 0;
        const total = articles.length;
        const a = articles[xlr.index];
        if (state.view === 'longreads' && !state.searching) {
          setNav({
            title: (a && a.title) || 'X 私密长文 · 收藏的长文',
            prevDisabled: xlr.index <= 0,
            nextDisabled: xlr.index >= total - 1,
            progress: `第 ${xlr.index + 1} / ${total} 篇 · 约 ${(a && a.read_minutes) || '?'} 分钟`
          });
        }
        return;
      }
      xlr.articles = articles;
      if (state.view === 'longreads' && xlr.view === 'catalog' && !state.searching) {
        showCatalog({ keepScroll: true });
      }
    } catch (e) { /* 静默失败，保留已有数据 */ }
  }

  /* ---------- 目录视图 ---------- */
  function renderTocCatalog() {
    const list = $('tocList');
    list.replaceChildren();
    xlr.lastToc = -1;
    xlr.articles.forEach((a, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toc-item';
      btn.textContent = a.title;
      btn.title = a.title;
      btn.addEventListener('click', () => {
        if (state.searching) exitSearch({ clearInput: true });
        showArticle(i);
        closeSidebar();
      });
      list.appendChild(btn);
    });
  }

  function buildHero() {
    const hero = el('div', 'xlr-hero');
    hero.appendChild(el('p', 'xlr-eyebrow', 'X Longreads · 收藏的长文'));
    const h1 = el('h1', 'xlr-hero-title');
    h1.appendChild(document.createTextNode('X 上值得精读的'));
    h1.appendChild(el('span', 'xlr-em', '长文'));
    hero.appendChild(h1);
    hero.appendChild(el('p', 'xlr-hero-desc',
      '把 X 上值得反复回看的长文与长帖收进来，保留原作者与译者署名，补上中文版式、目录与配图，做成可读、可搜索、可收藏的长读页。'));

    const total = { sections: 0, images: 0, chars: 0 };
    xlr.articles.forEach(a => {
      const st = articleStats(a);
      total.sections += st.sections;
      total.images += st.images;
      total.chars += st.chars;
    });
    const meta = el('ul', 'xlr-hero-meta');
    const add = (num, label) => {
      const li = document.createElement('li');
      li.appendChild(el('b', '', num));
      li.appendChild(document.createTextNode(label));
      meta.appendChild(li);
    };
    add(pad2(xlr.articles.length), '篇已收录');
    add(String(total.sections), '节正文');
    add(String(total.images), '张图表');
    add(total.chars.toLocaleString('en-US'), '字');
    hero.appendChild(meta);
    return hero;
  }

  function buildCard(a, i) {
    const card = el('article', 'xlr-card');
    card.tabIndex = 0;

    const coverWrap = el('div', 'xlr-card-coverwrap');
    const coverPath = safeAssetPath(a.cover);
    if (coverPath) {
      const img = document.createElement('img');
      img.className = 'xlr-cover';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = (typeof a.cover_alt === 'string' && a.cover_alt) ? a.cover_alt : (a.title || '封面');
      img.setAttribute('data-xl', coverPath);
      if (Array.isArray(a.cover_size) && a.cover_size.length === 2) {
        img.width = Number(a.cover_size[0]) || undefined;
        img.height = Number(a.cover_size[1]) || undefined;
      }
      coverWrap.appendChild(img);
    }
    coverWrap.appendChild(el('span', 'xlr-no', `NO. ${pad2(i + 1)}`));
    card.appendChild(coverWrap);

    const body = el('div', 'xlr-card-body');
    if (Array.isArray(a.tags) && a.tags.length) {
      const tags = el('ul', 'xlr-tags');
      a.tags.forEach(t => tags.appendChild(el('li', 'xlr-tag', t)));
      body.appendChild(tags);
    }
    body.appendChild(el('h3', 'xlr-card-title', a.title));
    if (a.title_en) body.appendChild(el('p', 'xlr-card-en', a.title_en));
    if (a.summary) body.appendChild(el('p', 'xlr-card-summary', a.summary));

    const meta = el('ul', 'xlr-card-meta');
    const addMeta = (k, v) => {
      if (!v) return;
      const li = document.createElement('li');
      li.appendChild(el('span', 'xlr-k', k));
      li.appendChild(document.createTextNode(String(v)));
      meta.appendChild(li);
    };
    addMeta('作者', a.author && a.author.name);
    addMeta('译者', a.translator && a.translator.name);
    if (a.source && a.source.text) addMeta('出处', a.source.text);
    if (a.collected) addMeta('收录', a.collected);
    body.appendChild(meta);

    const st = articleStats(a);
    const foot = el('div', 'xlr-card-foot');
    foot.appendChild(el('span', 'xlr-card-stats',
      `${st.sections} 节 · ${st.images} 图 · 约 ${a.read_minutes || '?'} 分钟 · 约 ${st.chars.toLocaleString('en-US')} 字`));
    const enter = document.createElement('button');
    enter.type = 'button';
    enter.className = 'xlr-enter';
    enter.textContent = '进入长读';
    enter.addEventListener('click', ev => { ev.stopPropagation(); showArticle(i); });
    foot.appendChild(enter);
    body.appendChild(foot);

    card.appendChild(body);
    card.setAttribute('role', 'button');
    card.addEventListener('click', () => showArticle(i));
    card.addEventListener('keydown', ev => {
      if (ev.target !== ev.currentTarget) return;   // 内部按钮的键盘事件不重复触发
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); showArticle(i); }
    });
    return card;
  }

  function showCatalog(opts) {
    const o = opts || {};
    if (xlr.view === 'article' && xlr.index >= 0) persistScroll();   // 离开文章前记录滚动
    xlr.view = 'catalog';
    xlr.index = -1;
    xlr.lastToc = -1;
    xlr.pinToc = -1;
    xlr.secEls = [];
    xlr.secUnits = [];
    const content = contentEl();
    const keep = o.keepScroll && content ? content.scrollTop : 0;

    const root = $('longreadsView');
    root.replaceChildren();
    if (!xlr.articles.length) {
      const empty = el('div', 'xlr-state xlr-empty');
      empty.appendChild(el('p', 'xlr-state-title', '还没有私密长文'));
      empty.appendChild(el('p', 'xlr-state-text', '把长文 JSON 放进私有仓库 book-1024 的 longreads/ 目录（图片放 longreads/assets/img/），这里会自动出现。'));
      root.appendChild(empty);
      renderTocCatalog();
      setNav({ title: 'X 私密长文 · 收藏的长文', prevDisabled: true, nextDisabled: true, progress: '共 0 篇' });
      if (content) content.scrollTop = 0;
      return;
    }
    const wrap = el('div', 'xlr-catalog');
    wrap.appendChild(buildHero());
    const cards = el('div', 'xlr-cards');
    xlr.articles.forEach((a, i) => cards.appendChild(buildCard(a, i)));
    wrap.appendChild(cards);
    root.appendChild(wrap);
    hydrateImages(root);

    renderTocCatalog();
    setNav({
      title: 'X 私密长文 · 收藏的长文',
      prevDisabled: true,
      nextDisabled: true,
      progress: `共 ${xlr.articles.length} 篇 · 最新收录在前`
    });
    if (content) content.scrollTop = keep;
  }

  /* ---------- 文章视图 ---------- */
  function buildSection(meta, blocks, secIdx, article) {
    const sec = document.createElement('section');
    sec.className = 'xlr-section';
    sec.id = 'xlr-s-' + secIdx;

    const head = el('div', 'xlr-sec-head');
    if (meta.secNo != null) head.appendChild(el('span', 'xlr-sec-no', pad2(meta.secNo)));
    const h2 = document.createElement('h2');
    h2.className = 'xlr-section-title';
    h2.textContent = meta.title || '';
    head.appendChild(h2);
    sec.appendChild(head);

    const units = [];
    (Array.isArray(blocks) ? blocks : []).forEach(b => {
      if (!b) return;
      if (b.type === 'p') {
        const p = document.createElement('p');
        p.className = 'xlr-p';
        const text = appendRuns(p, b.runs);
        units.push({ text: text, el: p });
        sec.appendChild(p);
      } else if (b.type === 'img') {
        const mid = String(b.mediaId || '');
        if (!MEDIA_RE.test(mid)) return;
        const fig = document.createElement('figure');
        fig.className = 'xlr-fig';
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.decoding = 'async';
        img.alt = (typeof b.caption === 'string' && b.caption) ? b.caption : (article.title || '图表');
        img.setAttribute('data-xl', 'assets/img/' + mid + '.jpg');
        if (Number(b.w) > 0) img.width = Number(b.w);
        if (Number(b.h) > 0) img.height = Number(b.h);
        fig.appendChild(img);
        if (typeof b.caption === 'string' && b.caption) {
          const cap = document.createElement('figcaption');
          cap.className = 'xlr-figcap';
          cap.textContent = b.caption;
          fig.appendChild(cap);
          units.push({ text: b.caption, el: cap });
        }
        sec.appendChild(fig);
      } else if (b.type === 'ul' || b.type === 'ol') {
        const list = document.createElement(b.type === 'ol' ? 'ol' : 'ul');
        list.className = 'xlr-list';
        (Array.isArray(b.items) ? b.items : []).forEach(it => {
          const li = document.createElement('li');
          let text = '';
          if (Array.isArray(it)) text = appendRuns(li, it);
          else if (it && typeof it.t === 'string') { li.textContent = it.t; text = it.t; }
          units.push({ text: text, el: li });
          list.appendChild(li);
        });
        sec.appendChild(list);
      }
    });

    xlr.secEls[secIdx] = sec;
    xlr.secUnits[secIdx] = units;
    return sec;
  }

  function buildBrief(brief) {
    const wrap = el('section', 'xlr-brief');
    const head = el('div', 'xlr-brief-head');
    if (brief.label) head.appendChild(el('p', 'xlr-brief-label', brief.label));
    if (brief.title) head.appendChild(el('h2', 'xlr-brief-title', brief.title));
    wrap.appendChild(head);
    if (brief.note) wrap.appendChild(el('p', 'xlr-brief-note', brief.note));
    if (Array.isArray(brief.cards) && brief.cards.length) {
      const grid = el('div', 'xlr-brief-cards');
      brief.cards.forEach(c => {
        if (!c) return;
        const card = el('div', 'xlr-brief-card');
        if (c.tag) card.appendChild(el('span', 'xlr-brief-tag', c.tag));
        if (c.title) card.appendChild(el('h3', 'xlr-brief-card-title', c.title));
        if (c.text) card.appendChild(el('p', 'xlr-brief-card-text', c.text));
        grid.appendChild(card);
      });
      wrap.appendChild(grid);
    }
    if (brief.pull && brief.pull.text) {
      const pull = el('blockquote', 'xlr-pull');
      pull.appendChild(el('p', 'xlr-pull-text', brief.pull.text));
      if (brief.pull.cite) pull.appendChild(el('cite', 'xlr-pull-cite', brief.pull.cite));
      wrap.appendChild(pull);
    }
    return wrap;
  }

  function buildFooter(a) {
    const footer = el('footer', 'xlr-foot');
    if (Array.isArray(a.source_rows) && a.source_rows.length) {
      const src = el('div', 'xlr-sources');
      a.source_rows.forEach(r => {
        if (!r) return;
        const row = el('div', 'xlr-source-row');
        row.appendChild(el('span', 'xlr-source-k', r.k == null ? '' : r.k));
        if (isHttpUrl(r.url)) row.appendChild(link(r.v == null ? r.url : r.v, r.url));
        else row.appendChild(el('span', 'xlr-source-v', r.v == null ? '' : r.v));
        src.appendChild(row);
      });
      footer.appendChild(src);
    }
    if (a.disclaimer) footer.appendChild(el('p', 'xlr-disclaimer', a.disclaimer));
    if (a.signature && typeof a.signature === 'object') {
      const sig = el('div', 'xlr-signature');
      if (a.signature.name) sig.appendChild(el('p', 'xlr-sig-name', a.signature.name));
      if (a.signature.role) sig.appendChild(el('p', 'xlr-sig-role', a.signature.role));
      if (a.signature.note) {
        /* note 允许含 <br>：按换行拆成文本节点 + br 元素，不解析其它标签 */
        const note = el('p', 'xlr-sig-note');
        String(a.signature.note).split(/<br\s*\/?>/i).forEach((part, idx) => {
          if (idx > 0) note.appendChild(document.createElement('br'));
          note.appendChild(document.createTextNode(part));
        });
        sig.appendChild(note);
      }
      footer.appendChild(sig);
    }
    return footer;
  }

  function buildArticle(a) {
    const art = el('article', 'xlr-article');

    const back = document.createElement('button');
    back.type = 'button';
    back.id = 'xlrBack';
    back.className = 'xlr-back';
    back.textContent = '← 全部长文';
    back.addEventListener('click', () => showCatalog());
    art.appendChild(back);

    /* 头部 */
    const head = el('header', 'xlr-head');
    head.appendChild(el('p', 'xlr-eyebrow', a.eyebrow || 'X LONG READ · 中文翻译'));
    const h1 = el('h1', 'xlr-title', a.title || '');
    head.appendChild(h1);
    if (a.title_en) head.appendChild(el('p', 'xlr-title-en', a.title_en));

    const meta = el('div', 'xlr-meta');
    const addMeta = (k, v, url) => {
      if (!v) return;
      const item = el('span', 'xlr-meta-item');
      item.appendChild(el('span', 'xlr-meta-k', k));
      if (isHttpUrl(url)) item.appendChild(link(v, url));
      else item.appendChild(document.createTextNode(String(v)));
      meta.appendChild(item);
    };
    if (a.author && a.author.name) addMeta('作者', a.author.name, a.author.url);
    if (a.translator && a.translator.name) addMeta('译者', a.translator.name, a.translator.url);
    if (a.source && a.source.text) {
      addMeta('出处', a.source.text, (a.source && (a.source.translated_post || a.source.original_post)));
    }
    if (a.collected) addMeta('收录', a.collected);
    if (a.read_minutes) addMeta('阅读', `约 ${a.read_minutes} 分钟`);
    head.appendChild(meta);

    if (Array.isArray(a.tags) && a.tags.length) {
      const tags = el('ul', 'xlr-tags');
      a.tags.forEach(t => tags.appendChild(el('li', 'xlr-tag', t)));
      head.appendChild(tags);
    }
    const coverPath = safeAssetPath(a.cover);
    if (coverPath) {
      const coverWrap = el('div', 'xlr-cover-wrap');
      const img = document.createElement('img');
      img.className = 'xlr-cover';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = (typeof a.cover_alt === 'string' && a.cover_alt) ? a.cover_alt : (a.title || '封面');
      img.setAttribute('data-xl', coverPath);
      if (Array.isArray(a.cover_size) && a.cover_size.length === 2) {
        img.width = Number(a.cover_size[0]) || undefined;
        img.height = Number(a.cover_size[1]) || undefined;
      }
      coverWrap.appendChild(img);
      head.appendChild(coverWrap);
    }
    if (a.summary) head.appendChild(el('p', 'xlr-summary', a.summary));
    art.appendChild(head);

    /* 统计条 */
    if (Array.isArray(a.hero_stats) && a.hero_stats.length) {
      const stats = el('div', 'xlr-stats');
      a.hero_stats.forEach(s => {
        if (!s) return;
        const item = el('div', 'xlr-stat');
        item.appendChild(el('b', 'xlr-stat-num', s.num == null ? '' : s.num));
        item.appendChild(el('span', 'xlr-stat-label', s.label == null ? '' : s.label));
        stats.appendChild(item);
      });
      art.appendChild(stats);
    }

    /* 编者速览 */
    if (a.brief && typeof a.brief === 'object') art.appendChild(buildBrief(a.brief));

    /* 正文：引言 + 各节 */
    xlr.secEls = [];
    xlr.secUnits = [];
    art.appendChild(buildSection({ title: '引言', secNo: null }, a.intro, 0, a));
    const secs = Array.isArray(a.sections) ? a.sections : [];
    secs.forEach((s, si) => {
      art.appendChild(buildSection({ title: (s && s.title) || '', secNo: si + 1 }, s && s.blocks, si + 1, a));
    });

    art.appendChild(buildFooter(a));
    return art;
  }

  function renderTocArticle(a) {
    const list = $('tocList');
    list.replaceChildren();
    xlr.lastToc = -1;
    const add = (label, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toc-item';
      btn.textContent = label;
      btn.title = label;
      btn.addEventListener('click', () => {
        if (state.searching) exitSearch({ clearInput: true });
        scrollToSection(idx);
        closeSidebar();
      });
      list.appendChild(btn);
    };
    add('00 引言', 0);
    const secs = Array.isArray(a.sections) ? a.sections : [];
    secs.forEach((s, si) => add(`${pad2(si + 1)} ${(s && s.title) || ''}`.trim(), si + 1));
  }

  function setTocActive(idx) {
    const items = $('tocList').querySelectorAll('.toc-item');
    if (!items.length) return;
    const i = Math.max(0, Math.min(idx, items.length - 1));
    if (xlr.lastToc === i) return;   // 高亮未变，避免每帧重复 DOM 操作
    xlr.lastToc = i;
    items.forEach((it, k) => {
      const on = k === i;
      it.classList.toggle('active', on);
      if (on) it.setAttribute('aria-current', 'true'); else it.removeAttribute('aria-current');
    });
    const active = items[i];
    if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
  }

  function currentSectionIndex() {
    const content = contentEl();
    if (!content) return 0;
    const total = xlr.secEls.length;
    if (!total) return 0;
    /* 已滚到底部：最后一节常因内容较短无法顶到视口上方，直接判为最后一节 */
    if (content.scrollTop + content.clientHeight >= content.scrollHeight - 4) return total - 1;
    const y = content.scrollTop + 140;
    let cur = 0;
    for (let i = 0; i < total; i++) {
      const s = xlr.secEls[i];
      if (s && s.offsetTop <= y) cur = i; else break;
    }
    return cur;
  }

  function flash(target) {
    if (!target || !target.classList) return;
    target.classList.add('xlr-flash');
    setTimeout(() => target.classList.remove('xlr-flash'), 1800);
  }

  function scrollToSection(sectionIdx, unitIdx) {
    const content = contentEl();
    const sec = xlr.secEls[sectionIdx];
    if (!content || !sec) return;
    if (unitIdx != null) {
      const unit = xlr.secUnits[sectionIdx] && xlr.secUnits[sectionIdx][unitIdx];
      if (unit && unit.el) {
        unit.el.scrollIntoView({ block: 'center' });
        flash(unit.el);
        /* 命中段居中时页面顶部可能还落在上一节，短暂锁定侧栏高亮为命中节 */
        xlr.pinToc = sectionIdx;
        setTocActive(sectionIdx);
        schedulePersist();
        setTimeout(() => { if (xlr.pinToc === sectionIdx) xlr.pinToc = -1; }, 900);
        return;
      }
    }
    const tb = toolbarEl();
    content.scrollTop = Math.max(0, sec.offsetTop - (tb ? tb.offsetHeight : 0) - 12);
    setTocActive(sectionIdx);
    schedulePersist();
  }

  function showArticle(i, opts) {
    const o = opts || {};
    if (i < 0 || i >= xlr.articles.length) return false;
    if (xlr.view === 'article' && xlr.index >= 0) persistScroll();
    xlr.view = 'article';
    xlr.index = i;
    const a = xlr.articles[i];

    const root = $('longreadsView');
    root.replaceChildren();
    root.appendChild(buildArticle(a));
    hydrateImages(root);
    renderTocArticle(a);

    const total = xlr.articles.length;
    setNav({
      title: a.title,
      prevDisabled: i <= 0,
      nextDisabled: i >= total - 1,
      progress: `第 ${i + 1} / ${total} 篇 · 约 ${a.read_minutes || '?'} 分钟`
    });

    const content = contentEl();
    if (o.jump && content) {
      scrollToSection(o.jump.sectionIdx, o.jump.unitIdx);
    } else {
      if (content) content.scrollTop = getArticleScroll(a.slug);
      setTocActive(currentSectionIndex());
    }
    return true;
  }

  /* ---------- 上一篇 / 下一篇 ---------- */
  function step(delta) {
    if (state.searching) exitSearch({ clearInput: true });   // 与书视图一致：翻篇前先退出搜索
    if (xlr.view !== 'article' || xlr.index < 0) return false;
    const n = xlr.index + delta;
    if (n < 0 || n >= xlr.articles.length) return false;
    return showArticle(n);
  }

  /* ---------- 搜索（跨全部长文） ---------- */
  function search(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) { exitSearch({ clearInput: false }); return; }
    const needle = q.toLowerCase();
    const content = contentEl();
    if (!xlr.searchActive) {
      xlr.savedBeforeSearch = content ? content.scrollTop : 0;
      xlr.searchActive = true;
    }

    const hits = [];
    let total = 0;
    const hitArticles = new Set();
    xlr.articles.forEach((a, ai) => {
      const intro = { title: '引言', blocks: a.intro };
      const secs = [intro].concat(Array.isArray(a.sections) ? a.sections : []);
      secs.forEach((s, si) => {
        let secCount = 0;
        const units = collectBlockTexts(s && s.blocks);
        units.forEach((txt, ui) => {
          if (!txt) return;
          const n = countHits(txt.toLowerCase(), needle);
          if (n > 0) {
            secCount += n;
            hits.push({
              ai, si, ui, text: txt, count: n,
              artTitle: a.title,
              secTitle: si === 0 ? '引言' : ((s && s.title) || '')
            });
          }
        });
        if (secCount > 0) { total += secCount; hitArticles.add(ai); }
      });
    });

    const box = $('searchResult');
    box.replaceChildren();

    const head = el('div', 'search-head');
    const h3 = document.createElement('h3');
    h3.textContent = hits.length ? `找到 ${total} 处 · 共 ${hitArticles.size} 篇` : `未找到「${q}」`;
    const back = document.createElement('button');
    back.type = 'button';
    back.id = 'searchBack';
    back.className = 'btn-mini';
    back.textContent = '← 返回正文';
    back.addEventListener('click', () => exitSearch({ clearInput: true }));
    head.append(h3, back);
    box.appendChild(head);

    hits.slice(0, MAX_HITS).forEach(hit => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'search-hit';
      const chap = el('span', 'hit-chapter', `${hit.artTitle} · ${hit.secTitle}`);
      item.appendChild(chap);
      if (hit.count > 1) item.appendChild(el('span', 'hit-count', ` · ${hit.count} 处`));
      item.appendChild(document.createElement('br'));
      const lower = hit.text.toLowerCase();
      const at = lower.indexOf(needle);
      const start = Math.max(0, at - 20);
      const end = Math.min(hit.text.length, at + needle.length + 60);
      const excerpt = (start > 0 ? '…' : '') + hit.text.slice(start, end) + (end < hit.text.length ? '…' : '');
      appendHighlighted(item, excerpt, q);
      item.addEventListener('click', () => openHit(hit.ai, hit.si, hit.ui));
      box.appendChild(item);
    });
    if (hits.length > MAX_HITS) {
      box.appendChild(el('p', 'search-more', `… 仅显示前 ${MAX_HITS} 条，共 ${hits.length} 条，请细化搜索词`));
    }

    state.searching = true;
    $('longreadsView').classList.add('hidden');
    box.classList.remove('hidden');
    if (content) content.scrollTop = 0;
  }

  function openHit(ai, si, ui) {
    exitSearch({ clearInput: true });          // 恢复 longreadsView 显示 + 清空输入
    showArticle(ai, { jump: { sectionIdx: si, unitIdx: ui } });
  }

  /* ---------- 对外接口 ---------- */
  async function open(token) {
    if (state.view !== 'longreads') return;
    xlr.token = token || '';
    if (xlr.loaded && xlr.articles.length) {
      showCatalog();
      updateActiveBookItem();
      refreshQuietly(token);
      return;
    }
    await reload(token);
  }

  function deactivate() {
    if (xlr.view === 'article') persistScroll();
    clearTimeout(persistTimer);
    xlr.searchActive = false;
    xlr.view = 'catalog';
    xlr.index = -1;
  }

  function savedScroll() {
    const v = xlr.savedBeforeSearch || 0;
    xlr.searchActive = false;
    /* 兜底：搜索发生在加载中/加载失败时，退出搜索后补渲染此刻应有的视图 */
    if (state.view === 'longreads') {
      const root = $('longreadsView');
      if (root && root.querySelector('.xlr-loading') && !xlr.loading) {
        if (xlr.loaded) showCatalog();
        else showErrorState(xlr.lastError || '无法读取长文数据');
      }
    }
    return v;
  }

  /* ---------- 滚动监听（scroll spy + 位置记忆） ---------- */
  function bindScroll() {
    const content = contentEl();
    if (!content) return;
    let raf = 0;
    content.addEventListener('scroll', () => {
      if (state.view !== 'longreads' || xlr.view !== 'article' || state.searching) return;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (state.view !== 'longreads' || xlr.view !== 'article' || state.searching) return;
        if (xlr.pinToc < 0) setTocActive(currentSectionIndex());
        schedulePersist();
      });
    }, { passive: true });
  }

  bindScroll();

  window.LongReads = {
    open: open,
    deactivate: deactivate,
    step: step,
    search: search,
    savedScroll: savedScroll,
    persistScroll: persistScroll
  };
})();
