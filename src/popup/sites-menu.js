/**
 * popup/sites-menu.js —— 弹窗内的「进入视频主页面」面板（快捷跳转到各视频网站官网）
 *
 * 【为什么做这个面板】
 * 用户想录制某站的视频时，常见动作是「先打开站点主页 → 搜索 / 进入播放页 → 再点扩展图标」。
 * 本面板把第一步收进弹窗：一键列出扩展当前支持的全部视频网站，选中即在**新标签页**打开
 * 对应官网主页，不必再手动输入网址或翻书签。
 *
 * 【为什么站点清单不写死在这里】
 * 站点差异的唯一事实来源是 `shared/sites.js` 的注册表（id / label / hostSuffixes / home）。
 * 本模块只在运行时遍历该注册表，因此**新增站点后本面板自动多出一项**，不会与录制链路
 * 的支持范围漂移。品牌配色（BRAND）纯属展示层，是为好看而加的装饰：注册表里没维护配色的
 * 站点会按 id 哈希取一个兜底色，功能不受影响。
 *
 * 【为什么自己建 DOM 而不是写在 popup.html 里】
 * 与 popup/settings.js 同一取舍：这是一个自成一体的小组件（含内联样式与交互），
 * 全部收敛在本文件里，popup.html 只需一个按钮和一个 script 标签，主界面不会被撑长。
 *
 * 【跳转方式与录制的关系】
 * 面板用 `chrome.tabs.create` 打开**新标签页**，不改动当前页面。但新标签页会成为活动
 * 标签页，而录制期切换标签页会被判定为录制中断（见 background）：因此 popup.js 在
 * 「录制中 / 倒计时中 / 处理中」会把入口按钮置灰，避免用户点一下反而把录制停掉。
 */
(() => {
  'use strict';

  const STYLE_ID = 'yr-site-menu-style';

  /**
   * 各站点的品牌徽标（仅展示层）：bg 为圆形底（支持渐变），glyph 为徽标内文字。
   * 用「品牌色 + 缩写字母」而不是外链图标：manifest / 自检要求零外部资源
   * （popup.html 不得引用 http(s) 资源），本地也不引入任何图片素材。
   */
  const BRAND = {
    youtube: { bg: '#ff0000', glyph: 'YT' },
    bilibili: { bg: 'linear-gradient(135deg, #00a1d6, #fb7299)', glyph: 'B' },
    dailymotion: { bg: '#0066dc', glyph: 'D' },
    vimeo: { bg: '#1ab7ea', glyph: 'V' },
    instagram: { bg: 'linear-gradient(135deg, #f58529, #dd2a7b 55%, #8134af)', glyph: 'IG' },
    facebook: { bg: '#1877f2', glyph: 'f' },
    tiktok: { bg: 'linear-gradient(135deg, #25f4ee, #fe2c55)', glyph: 'TT' },
    douyin: { bg: 'linear-gradient(135deg, #00f2ea, #fe2c55)', glyph: '抖' },
  };

  /** 注册表新增站点但未维护配色时的兜底徽标底色（按 id 哈希稳定取色，不影响跳转） */
  const FALLBACK_BG = ['#5f6368', '#1a73e8', '#0f9d58', '#8e24aa', '#f29900', '#00838f'];

  const CSS =
    '.yr-site-mask{position:fixed;left:0;top:0;right:0;bottom:0;z-index:9999;' +
    'display:flex;align-items:center;justify-content:center;padding:10px;' +
    'background:rgba(0,0,0,.3);font-family:inherit;box-sizing:border-box;}' +
    '.yr-site-mask[hidden]{display:none!important;}' +
    '.yr-site-card{display:flex;flex-direction:column;width:100%;max-height:100%;' +
    'border-radius:12px;background:#ffffff;color:#111111;overflow:hidden;' +
    'box-shadow:0 12px 32px rgba(0,0,0,.3);}' +
    '.yr-site-head{display:flex;align-items:center;gap:8px;flex:none;padding:10px 12px;' +
    'border-bottom:1px solid rgba(0,0,0,.08);}' +
    '.yr-site-title{font-size:13px;font-weight:600;}' +
    '.yr-site-close{margin-left:auto;width:24px;height:24px;flex:none;border:none;border-radius:6px;' +
    'background:transparent;color:inherit;font-size:16px;line-height:1;cursor:pointer;}' +
    '.yr-site-close:hover{background:rgba(0,0,0,.07);}' +
    '.yr-site-body{flex:1;min-height:0;padding:10px 12px 12px;overflow:auto;}' +
    '.yr-site-sub{margin:0 0 10px;font-size:11px;line-height:1.5;color:#8a8a8a;}' +
    '.yr-site-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;}' +
    '.yr-site-item{position:relative;display:flex;align-items:center;gap:8px;width:100%;' +
    'padding:8px;border:1px solid rgba(0,0,0,.12);border-radius:10px;background:transparent;' +
    'color:inherit;font:inherit;font-size:11.5px;text-align:left;cursor:pointer;' +
    'transition:border-color .15s ease,background .15s ease,transform .15s ease,box-shadow .15s ease;}' +
    '.yr-site-item:hover{border-color:rgba(26,115,232,.55);background:rgba(26,115,232,.07);' +
    'transform:translateY(-1px);box-shadow:0 4px 10px rgba(0,0,0,.12);}' +
    '.yr-site-item:active{transform:translateY(0);}' +
    '.yr-site-item:focus-visible{outline:2px solid #1a73e8;outline-offset:1px;}' +
    '.yr-site-item-current{border-color:rgba(26,115,232,.75);}' +
    '.yr-site-badge{flex:none;display:flex;align-items:center;justify-content:center;' +
    'width:24px;height:24px;border-radius:50%;color:#ffffff;font-size:10px;font-weight:700;' +
    'letter-spacing:.02em;}' +
    '.yr-site-name{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}' +
    '.yr-site-now{position:absolute;top:-6px;right:6px;padding:0 5px;border-radius:999px;' +
    'background:#1a73e8;color:#ffffff;font-size:9px;line-height:14px;}' +
    '.yr-site-foot{margin:10px 0 0;font-size:11px;line-height:1.55;color:#8a8a8a;}' +
    '@media (prefers-color-scheme:dark){' +
    '.yr-site-mask{background:rgba(0,0,0,.55);}' +
    '.yr-site-card{background:#282828;color:#f1f1f1;box-shadow:0 12px 32px rgba(0,0,0,.6);}' +
    '.yr-site-head{border-bottom-color:rgba(255,255,255,.12);}' +
    '.yr-site-close:hover{background:rgba(255,255,255,.1);}' +
    '.yr-site-sub,.yr-site-foot{color:#9c9c9c;}' +
    '.yr-site-item{border-color:rgba(255,255,255,.16);}' +
    '.yr-site-item:hover{border-color:rgba(107,161,255,.7);background:rgba(107,161,255,.14);' +
    'box-shadow:0 4px 10px rgba(0,0,0,.45);}' +
    '.yr-site-item:focus-visible{outline-color:#6ba1ff;}' +
    '.yr-site-item-current{border-color:rgba(107,161,255,.8);}' +
    '.yr-site-now{background:#6ba1ff;color:#121212;}' +
    '}';

  /** 面板状态（DOM 懒建，close 只隐藏不销毁 —— 与设置模态框一致，开关不闪烁） */
  const S = { root: null, grid: null, opened: false };

  /** 支持的站点注册表（shared/sites.js 为唯一数据源；未加载时返回空数组） */
  function siteList() {
    const lib = window.YRSites;
    return lib && Array.isArray(lib.SITES) ? lib.SITES : [];
  }

  /** 站点官网主页地址（优先注册表 home，其次按主域名兜底） */
  function homeOf(site) {
    const lib = window.YRSites;
    if (lib && typeof lib.homeUrlOf === 'function') return lib.homeUrlOf(site);
    const host = Array.isArray(site && site.hostSuffixes) && site.hostSuffixes[0];
    return host ? 'https://' + host + '/' : '';
  }

  /** 站点徽标（品牌色 + 缩写；未维护配色时按 id 哈希兜底取色） */
  function brandOf(site) {
    const known = BRAND[site.id];
    if (known) return known;
    const id = String(site.id || '');
    let hash = 0;
    for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
    return {
      bg: FALLBACK_BG[hash % FALLBACK_BG.length],
      glyph: (id.charAt(0) || '?').toUpperCase(),
    };
  }

  /** 站点展示名（统一用注册表 label，与文件名前缀 / 弹窗其它文案的站点名保持一致） */
  function nameOf(site) {
    return String(site.label || site.id || '');
  }

  /** 在新标签页打开站点主页并关闭弹窗（chrome.tabs 不可用时退回 window.open） */
  function goTo(url) {
    if (!url) return;
    try {
      if (chrome && chrome.tabs && typeof chrome.tabs.create === 'function') {
        chrome.tabs.create({ url, active: true });
        close();
        window.close();
        return;
      }
    } catch (err) {
      /* 落到下方的 window.open 兜底 */
    }
    try {
      window.open(url, '_blank');
    } catch (err) {
      /* 弹窗被拦截：保持面板打开，用户可重试 */
      return;
    }
    close();
    window.close();
  }

  function make(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  /** 建面板骨架（站点条目在 open 时按当前注册表重建，保证清单始终最新） */
  function build() {
    if (S.root) return;
    ensureStyle();

    const root = make('div', 'yr-site-mask');
    root.hidden = true;
    // 点遮罩空白处关闭（点卡片内部不关）
    root.addEventListener('click', (e) => {
      if (e.target === root) close();
    });

    const card = make('div', 'yr-site-card');
    const head = make('div', 'yr-site-head');
    head.appendChild(make('span', 'yr-site-title', '进入视频主页面'));
    const btnClose = make('button', 'yr-site-close', '×');
    btnClose.type = 'button';
    btnClose.title = '关闭';
    btnClose.setAttribute('aria-label', '关闭');
    btnClose.addEventListener('click', close);
    head.appendChild(btnClose);

    const body = make('div', 'yr-site-body');
    body.appendChild(make('p', 'yr-site-sub', '选择一个视频网站，将在新标签页打开它的主页。'));
    const grid = make('div', 'yr-site-grid');
    body.appendChild(grid);
    body.appendChild(
      make(
        'p',
        'yr-site-foot',
        '以上为当前支持录制的全部网站。若站点要求登录，请先在新标签页登录，再回到视频播放页录制。'
      )
    );

    card.appendChild(head);
    card.appendChild(body);
    root.appendChild(card);
    document.body.appendChild(root);

    S.root = root;
    S.grid = grid;
  }

  /** 按当前注册表重建站点条目；currentSiteId 命中的那项加「当前」标记 */
  function renderItems(currentSiteId) {
    S.grid.textContent = '';
    const list = siteList();
    for (const site of list) {
      const item = make('button', 'yr-site-item');
      item.type = 'button';
      item.dataset.site = site.id;
      const isCurrent = !!currentSiteId && site.id === currentSiteId;
      if (isCurrent) item.classList.add('yr-site-item-current');

      const brand = brandOf(site);
      const badge = make('span', 'yr-site-badge', brand.glyph);
      badge.style.background = brand.bg;
      item.appendChild(badge);
      item.appendChild(make('span', 'yr-site-name', nameOf(site)));

      // 悬停提示写明完整名称与目标地址（窄卡片里名称可能被省略号截断）
      const fullName = site.labelZh ? site.label + '（' + site.labelZh + '）' : site.label;
      item.title = fullName + (isCurrent ? ' · 当前站点' : ' · 打开主页');
      if (isCurrent) item.appendChild(make('span', 'yr-site-now', '当前'));

      item.addEventListener('click', () => goTo(homeOf(site)));
      S.grid.appendChild(item);
    }
  }

  function onKeyDown(e) {
    if ((e.key || '') === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }

  /** 打开面板；currentSiteId 为当前标签页所属站点（无则传空） */
  function open(currentSiteId) {
    build();
    renderItems(currentSiteId);
    S.root.hidden = false;
    if (!S.opened) {
      document.addEventListener('keydown', onKeyDown, true);
      S.opened = true;
    }
  }

  function close() {
    if (!S.root || S.root.hidden) return;
    S.root.hidden = true;
    if (S.opened) {
      document.removeEventListener('keydown', onKeyDown, true);
      S.opened = false;
    }
  }

  window.YRSiteMenu = { open, close };
})();
