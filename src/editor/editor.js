/**
 * editor.js —— 视频时间裁剪编辑器主逻辑（阶段十二）
 *
 * 数据来源：优先读取「保存后暂存」的待裁剪视频（shared/pending-video.js，OPFS）；
 * 读取不到（暂存失败 / 已被处理）时退化为让用户自行选择本地视频文件。
 *
 * 职责（高内聚）：把「读取视频 → 生成胶片缩略图 → iOS 风格时间条选区间 →
 * 试听预览 → 调用导出内核覆盖保存原文件」串起来；本身不含时间条与导出实现
 * （分别独立在 trim-bar.js / exporter.js），三者为兄弟模块，互不引用内部细节。
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const videoEl = $('player');

  const dlog = (...args) => console.log('[YR-Editor]', ...args);

  /**
   * 默认保存名：video + 年月日时分秒（video-YYYYMMDD-HHmmss，如 video-20261216-143025）。
   * 每次生成都带时间戳，避免连续保存时沿用同一个 video 名字而互相覆盖。
   */
  function defaultVideoName() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return (
      'video-' +
      now.getFullYear() +
      pad(now.getMonth() + 1) +
      pad(now.getDate()) +
      '-' +
      pad(now.getHours()) +
      pad(now.getMinutes()) +
      pad(now.getSeconds())
    );
  }

  const ui = {
    fileName: $('file-name'),
    empty: $('empty'),
    emptyText: $('empty-text'),
    loading: $('loading'),
    loadingText: $('loading-text'),
    exportBox: $('export'),
    exportBar: $('export-bar'),
    exportMeta: $('export-meta'),
    playBtn: $('btn-play'),
    icoPlay: $('ico-play'),
    curTime: $('cur-time'),
    totalTime: $('total-time'),
    rangeLabel: $('range-label'),
    clipDur: $('clip-dur'),
    status: $('status'),
    saveBtn: $('btn-save'),
    nameOpt: $('name-opt'),
    nameInput: $('opt-name'),
    audioOpt: $('audio-opt'),
    audioChk: $('opt-audio'),
    audioLabel: $('audio-label'),
    subtitleOpt: $('subtitle-opt'),
    subtitleChk: $('opt-subtitle'),
    subtitleLabel: $('subtitle-label'),
    subtitleLangOpt: $('subtitle-lang-opt'),
    subtitleLangSel: $('opt-subtitle-lang'),
    subtitlePackBtn: $('btn-subtitle-pack'),
    modal: $('lang-modal'),
    mTitle: $('lang-modal-title'),
    mDesc: $('lang-modal-desc'),
    mNote: $('lang-modal-note'),
    mActions: $('lang-modal-actions'),
    mProgress: $('lang-modal-progress'),
    mBar: $('lang-modal-bar'),
    mBarFill: $('lang-modal-bar-fill'),
    mSteps: $('lang-modal-steps'),
    mMeta: $('lang-modal-meta'),
    closeBtn: $('btn-close'),
    pickBtn: $('btn-pick'),
    picker: $('file-picker'),
    trimBarHolder: $('trim-bar'),
  };

  /** 编辑会话状态 */
  const S = {
    blob: null, // 当前编辑的视频数据
    filename: '', // 当前视频的原始文件名（也是默认的保存文件名）
    objectUrl: '',
    duration: 0,
    loaded: false,
    filmReady: false,
    exporting: false,
    saved: false,
    saveAudio: true, // 「同时保存音频」勾选状态（默认勾选，偏好持久化在 storage.sync）
    saveSubtitle: false, // 「生成 TXT / SRT 字幕」勾选状态（默认不勾选，偏好持久化在 storage.sync）
    subtitleLang: '', // 字幕识别语言（决定需要下载哪个端上语言包）
    subtitleSupported: false, // 本机是否具备端上（本机离线）语音识别能力
    videoReady: false,
    watchTimer: 0,
    loadSeq: 0,
  };

  // ===================== 通用工具 =====================

  function fmtTime(sec) {
    const val = Math.max(0, Number(sec) || 0);
    const m = Math.floor(val / 60);
    const s = val % 60;
    // 保留一位小数，例如 00:05.2
    return String(m).padStart(2, '0') + ':' + s.toFixed(1).padStart(4, '0');
  }

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 秒 → `M:SS` / `H:MM:SS`（用于下载计时；与视频时间码 fmtTime 的格式刻意区分开） */
  function fmtClock(sec) {
    const total = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h) return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    return m + ':' + String(s).padStart(2, '0');
  }

  function hasFiniteDuration(video) {
    const d = Number(video && video.duration);
    return isFinite(d) && d > 0;
  }

  function syncVideoDuration() {
    if (!hasFiniteDuration(videoEl)) return false;
    const dur = Number(videoEl.duration);
    if (dur === S.duration && S.loaded) return true; // 已同步过且值没变
    S.duration = dur;
    ui.totalTime.textContent = fmtTime(S.duration);
    return true;
  }

  /** 把视频 seek 到指定秒并等待 seeked（超时不阻断，返回 false 表示超时） */
  function seekTo(video, target, timeoutMs) {
    return new Promise((resolve) => {
      const t = clamp(target, 0, Math.max(0, (video.duration || 0) - 0.001));
      if (!isFinite(t) || Math.abs(video.currentTime - t) < 0.03) {
        resolve(true);
        return;
      }
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        video.removeEventListener('seeked', handler);
        resolve(false);
      }, timeoutMs || 2500);
      const handler = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        video.removeEventListener('seeked', handler);
        resolve(true);
      };
      video.addEventListener('seeked', handler);
      try {
        video.currentTime = t;
      } catch (err) {
        clearTimeout(timer);
        done = true;
        video.removeEventListener('seeked', handler);
        resolve(false);
      }
    });
  }

  function setStatus(text, kind) {
    ui.status.textContent = text || '';
    ui.status.className = 'ed-status' + (kind === 'ok' ? ' is-ok' : kind === 'err' ? ' is-err' : '');
  }

  function setLoading(text) {
    ui.loading.hidden = false;
    ui.loadingText.textContent = text || '正在准备视频…';
  }

  function hideLoading() {
    ui.loading.hidden = true;
  }

  /** 常见媒体扩展名：输入框只保留基础名，扩展名由导出内核按封装格式补全 */
  const MEDIA_EXT_RE = /\.(mp4|webm|mov|mkv|m4v|avi|mp3|m4a|wav|ogg|weba|aac|flac)$/i;

  /**
   * 归一化用户输入的基础文件名：去空白、剔除下载器不接受的路径与非法字符，
   * 并剥掉可能被带入的媒体扩展名（保存时由导出内核按实际封装格式补全）。
   * 输入为空（或只剩 . / ..）时回退到默认名。
   */
  function normalizeSaveName(raw, fallback) {
    let name = String(raw == null ? '' : raw).trim();
    name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    name = name.replace(MEDIA_EXT_RE, '').replace(/[. ]+$/, '');
    if (!name) name = String(fallback || '').replace(MEDIA_EXT_RE, '').trim() || defaultVideoName();
    return name;
  }

  /** 把输入框重置为当前视频的默认文件名（不含扩展名，每次载入新视频时调用） */
  function resetNameInput(filename) {
    const name = normalizeSaveName(filename, defaultVideoName());
    ui.nameInput.value = name;
    ui.nameOpt.title = '保存时使用的文件名（不含扩展名；视频与音频同名）：' + name;
  }

  /** 是否对原片做了实际裁剪（选区不等于整段） */
  function rangeIsTrimmed() {
    if (!bar || !S.duration) return false;
    const { start, end } = bar.getRange();
    return end - start < S.duration - 0.2;
  }

  function rangeIsFull() {
    if (!bar || !S.duration) return true;
    const { start, end } = bar.getRange();
    return start <= 0.02 && end >= S.duration - 0.02;
  }

  // ===================== 时间条回调 =====================

  /** 时间条实例（在 setupTrimBar 中创建） */
  let bar = null;

  function onBarRangeChange(range) {
    syncRangeUI(range);
    refreshSaveState();
    if (!range) return;
    if (!range.committing) return; // 拖动过程的实时预览由 onSeek 处理，这里只刷新区间文字
    if (rangeIsTrimmed()) {
      setStatus(S.saved ? '已调整裁剪区间，保存将再次替换原文件。' : '');
    } else {
      setStatus('');
    }
    // 定格到刚拖动的那根黄线位置（白线保持贴合，避免松手后回跳）
    onBarSeek(range.source === 'end' ? range.end : range.start, true);
  }

  /** 拖动黄线时的实时预览节流：每帧至多 seek 一次，既跟手又避免高频 seek 卡顿 */
  let previewRaf = 0;
  let previewTime = 0;

  function previewSeek(time) {
    const t = Number(time);
    previewTime = isFinite(t) ? t : 0;
    if (previewRaf) return;
    previewRaf = window.requestAnimationFrame(() => {
      previewRaf = 0;
      onBarSeek(previewTime, false);
    });
  }

  function onBarSeek(time, committing) {
    if (!S.videoReady || S.exporting) return;
    // 精确提交时丢弃仍在排队的预览帧，避免用旧位置覆盖最终定位
    if (committing && previewRaf) {
      window.cancelAnimationFrame(previewRaf);
      previewRaf = 0;
    }
    const v = videoEl;
    if (!v.paused) v.pause(); // 拖动画帧预览时先暂停

    // 增加数值安全检查，防止 NaN 导致 currentTime 报错
    let t = Number(time);
    if (!isFinite(t)) t = 0;

    const target = clamp(t, 0, Math.max(0, S.duration - 0.001));
    try {
      v.currentTime = target;
      if (bar) bar.setPlayhead(target);
    } catch (err) {
      dlog('Seek error:', err);
    }
  }

  function setupTrimBar() {
    bar = window.YRTrimBar.create(ui.trimBarHolder, {
      minSpan: 0.1,
      onRangeChange: (r) => onBarRangeChange(r),
      // 拖动把手 / 播放头时用节流实时预览，松手提交时立即精确 seek
      onSeek: (t, committing) => (committing ? onBarSeek(t, true) : previewSeek(t)),
    });
    if (S.duration > 0) bar.setDuration(S.duration);
  }

  /** 只负责刷新「保留区间 / 时长」两行文字（不写状态消息，消息由具体动作触发） */
  function syncRangeUI(range) {
    const r = range || (bar && bar.getRange()) || { start: 0, end: 0 };
    ui.rangeLabel.textContent = fmtTime(r.start) + ' – ' + fmtTime(r.end);
    ui.clipDur.textContent = fmtTime(Math.max(0, r.end - r.start)) + ' / ' + fmtTime(S.duration);
  }

  /**
   * 按加载状态刷新「保存」按钮可用性（setSaveEnabled 已提升声明）。
   * 注意：不要求选区被裁剪过 —— 未改动黄色竖线时保存的是完整视频，
   * 改动后才保存裁剪后的区间，两种情况下保存都应可用。
   */
  function refreshSaveState() {
    setSaveEnabled(S.loaded && S.filmReady && !S.exporting);
  }

  // ===================== 播放控制 =====================

  function updatePlayIcon(playing) {
    ui.playBtn.classList.toggle('is-playing', !!playing);
  }

  function togglePlay() {
    if (!S.videoReady || S.exporting || !S.filmReady) return;
    const v = videoEl;
    if (!v.paused) {
      v.pause();
      return;
    }
    const { start, end } = bar.getRange();
    if (v.currentTime < start || v.currentTime >= end) v.currentTime = start;
    v.play().catch(() => {});
  }

  function onTimeUpdate() {
    const t = videoEl.currentTime;
    ui.curTime.textContent = fmtTime(t);
    if (bar) bar.setPlayhead(t);
  }

  // ===================== 键盘快捷键 =====================
  // 空格：播放 / 暂停；← / →：播放位置前后移动；Shift+←/→ 大步移动。
  // 注意：这些按键全局拦截（按钮聚焦时同样生效），因此必须 preventDefault，
  // 否则空格默认会去触发当前聚焦按钮（如「保存」），导致功能冲突。
  function nudgePlayhead(deltaSec) {
    if (!S.videoReady || S.exporting) return;
    const v = videoEl;
    const upper = Math.max(0, (S.duration || 0) - 0.001);
    const target = clamp(v.currentTime + deltaSec, 0, upper);
    v.currentTime = target;
    if (bar) bar.setPlayhead(target);
    ui.curTime.textContent = fmtTime(target);
  }

  /** 焦点是否位于可输入控件内（输入场景不拦截快捷键、也不阻止默认行为） */
  function isTypingTarget(node) {
    const tag = node && (node.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || !!(node && node.isContentEditable);
  }

  function onKeyDown(ev) {
    // 模态框打开时：Esc 关闭；方向键不响应（避免在弹窗背后把视频播起来）；
    // 空格仍交给模态框内的按钮（Enter / 空格均可确认）
    if (!ui.modal.hidden) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        resolveLangModal('cancel');
        return;
      }
      if (ev.code === 'ArrowLeft' || ev.code === 'ArrowRight') {
        ev.preventDefault();
        return;
      }
      if (ev.code === 'Space' && !ui.mActions.contains(ev.target)) ev.preventDefault();
      return;
    }
    if (isTypingTarget(ev.target)) {
      return; // 输入场景不拦截
    }
    if (ev.code === 'Space') {
      ev.preventDefault();
      if (!ev.repeat) togglePlay(); // 长按空格不连续翻转
    } else if (ev.code === 'ArrowLeft') {
      ev.preventDefault();
      nudgePlayhead(-stepForKey(ev));
    } else if (ev.code === 'ArrowRight') {
      ev.preventDefault();
      nudgePlayhead(stepForKey(ev));
    }
  }

  /**
   * 方向键步长：单击 1s；Shift 大步 5s；
   * 按住自动连发时缩到 0.25s，便于快速扫看又不至于飞得太快。
   */
  function stepForKey(ev) {
    if (ev.repeat) return 0.25;
    return ev.shiftKey ? 5 : 1;
  }

  // ===================== 缩略胶片 =====================

  /** 从视频源裁出「盖满整格」的画面画进格内（cover） */
  function drawCoverCell(ctx, video, cell) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh || !cell || cell.w <= 0 || cell.h <= 0) return;
    const cellA = cell.w / cell.h;
    const videoA = vw / vh;
    let sx, sy, sw, sh;
    if (videoA > cellA) {
      sh = vh;
      sy = 0;
      sw = vh * cellA;
      sx = (vw - sw) / 2;
    } else {
      sw = vw;
      sx = 0;
      sh = vw / cellA;
      sy = (vh - sh) / 2;
    }
    ctx.drawImage(video, sx, sy, sw, sh, cell.x, cell.y, cell.w, cell.h);
  }

  /** 逐格 seek 原片并绘制缩略帧 */
  async function paintFilm() {
    if (!bar || !S.duration) return false;
    const info = bar.layoutInfo();
    const cells = info.cells || [];
    if (!cells.length || info.cssW <= 0) return false;

    const ctx = info.ctx;
    // 先画黑色底（canvas.width 被重设后 transform 已复位）
    ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0);
    ctx.fillStyle = '#101010';
    ctx.fillRect(0, 0, info.cssW, info.cssH);

    const video = videoEl;
    const wasMuted = video.muted;
    video.muted = true;
    const n = cells.length;
    for (let i = 0; i < n; i++) {
      const mid = ((i + 0.5) / n) * S.duration;
      await seekTo(video, mid, 3000);
      try {
        if (video.readyState >= 2 && video.videoWidth > 0) {
          drawCoverCell(ctx, video, cells[i]);
        }
      } catch (err) {
        /* 单格绘制失败：跳过 */
      }
      if (i % 4 === 3) {
        setLoading('正在生成预览画面… ' + Math.round(((i + 1) / n) * 100) + '%');
        await new Promise((r) => requestAnimationFrame(r));
      }
    }
    video.muted = wasMuted;
    await seekTo(video, 0, 3000);
    video.pause();
    return true;
  }

  // ===================== 视频加载流程 =====================

  function registerVideoEvents() {
    videoEl.addEventListener('loadedmetadata', syncVideoDuration);
    videoEl.addEventListener('durationchange', syncVideoDuration);
    videoEl.addEventListener('timeupdate', onTimeUpdate);
    videoEl.addEventListener('play', () => updatePlayIcon(true));
    videoEl.addEventListener('pause', () => updatePlayIcon(false));
    videoEl.addEventListener('ended', () => {
      videoEl.pause();
      updatePlayIcon(false);
      if (bar) bar.setPlayhead(S.duration);
    });
  }

  function failLoad(message) {
    hideLoading();
    setStatus('加载失败：' + message, 'err');
  }

  /** 在设置新视频源前等待元数据，避免本地 / OPFS 文件过快触发导致漏监听 */
  function waitForVideoMetadata(loadSeq, timeoutMs) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(
        () => finish(new Error('视频加载超时，未能读取元数据。')),
        timeoutMs || 15000
      );
      const cleanup = () => {
        clearTimeout(timer);
        videoEl.removeEventListener('loadedmetadata', onLoadedMetadata);
        videoEl.removeEventListener('durationchange', onLoadedMetadata);
        videoEl.removeEventListener('loadeddata', onLoadedMetadata);
        videoEl.removeEventListener('error', onError);
      };
      const finish = (err) => {
        if (done) return;
        done = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };
      const onLoadedMetadata = () => {
        if (loadSeq !== S.loadSeq) return;
        if (syncVideoDuration()) finish();
      };
      const onError = () => {
        if (loadSeq !== S.loadSeq) return;
        const mediaErr = videoEl.error;
        let msg = '视频加载失败，文件可能已损坏或格式不受支持。';
        if (mediaErr) {
          msg += ` (Code: ${mediaErr.code}${mediaErr.message ? ', ' + mediaErr.message : ''})`;
        }
        finish(new Error(msg));
      };
      if (loadSeq !== S.loadSeq) {
        finish(new Error('视频源已变更，请重试。'));
        return;
      }
      // 注意：这里不再立即调用 syncVideoDuration，因为 src 刚刚被设置，
      // 必须等待浏览器触发加载事件，以确保读取的是新视频的元数据。
      videoEl.addEventListener('loadedmetadata', onLoadedMetadata);
      videoEl.addEventListener('durationchange', onLoadedMetadata);
      videoEl.addEventListener('loadeddata', onLoadedMetadata);
      videoEl.addEventListener('error', onError);
    });
  }

  /**
   * 主装配：给定 blob / filename 后，加载视频 → 建时间条 → 生成胶片 → 放开交互。
   */
  async function loadAndSetup(blob, filename) {
    const loadSeq = ++S.loadSeq;
    if (S.objectUrl) {
      try {
        URL.revokeObjectURL(S.objectUrl);
      } catch (err) {
        /* ignore */
      }
    }
    S.blob = blob;
    S.filename = filename || defaultVideoName() + '.mp4';
    S.duration = 0;
    S.loaded = false;
    S.filmReady = false;
    S.saved = false;
    S.videoReady = false;
    S.objectUrl = URL.createObjectURL(blob);

    ui.fileName.textContent = S.filename || '—';
    ui.fileName.title = S.filename || '';
    resetNameInput(S.filename); // 文件名输入框默认填入本次要保存的文件名
    ui.empty.hidden = true;
    setLoading('正在准备视频…');
    setStatus('');
    ui.curTime.textContent = '00:00';
    ui.totalTime.textContent = '00:00';
    updatePlayIcon(false);
    
    // 强制复位播放器状态，避免旧视频残留元数据干扰
    try {
      videoEl.pause();
      videoEl.removeAttribute('src');
      videoEl.load();
      // 给浏览器一个微任务时间来响应 src 清除
      await new Promise(r => setTimeout(r, 0));
    } catch (err) {
      /* ignore */
    }
    videoEl.muted = false; // 预览默认有声（页面已不再提供静音开关）

    try {
      const ready = waitForVideoMetadata(loadSeq, 15000);
      videoEl.src = S.objectUrl;
      videoEl.load();
      await ready;
    } catch (err) {
      failLoad(String((err && err.message) || err));
      return;
    }

    if (loadSeq !== S.loadSeq) return;
    if (!syncVideoDuration()) {
      failLoad('无法读取视频时长，文件可能已损坏或格式不受支持。');
      return;
    }
    S.loaded = true;

    if (bar) {
      bar.setDuration(S.duration);
    } else {
      setupTrimBar();
    }
    syncRangeUI();

    // 生成胶片缩略图（完成后才开放交互）
    setLoading('正在生成预览画面…');
    const ok = await paintFilm();
    if (!ok) {
      hideLoading();
      setStatus('提示：未能生成预览缩略图，仍可直接拖动选取。', '');
    }
    S.filmReady = true;
    hideLoading();
    S.videoReady = true;
    refreshSaveState();
    setStatus('');
    // 常驻边界监视：播放到选区末端即停（每 80ms 校验一次，轻量）
    if (!S.watchTimer) {
      S.watchTimer = window.setInterval(() => {
        const v = videoEl;
        if (S.exporting || !v || v.paused) return;
        const { end } = bar ? bar.getRange() : { end: 0 };
        if (end > 0 && v.currentTime >= end - 0.04) {
          v.pause();
          if (bar) bar.setPlayhead(Math.min(v.currentTime, end));
          updatePlayIcon(false);
        }
      }, 80);
    }
  }

  // ===================== 保存（裁剪导出并替换原文件） =====================

  function setExportProgress(ratio) {
    const pct = Math.round(clamp(ratio || 0, 0, 1) * 100);
    ui.exportBar.style.width = pct + '%';
    const { start, end } = bar ? bar.getRange() : { start: 0, end: 0 };
    const elapsed = Math.max(0, (end - start) * (ratio || 0));
    ui.exportMeta.textContent =
      pct + '%' + '（已处理 ' + fmtTime(elapsed) + ' / ' + fmtTime(Math.max(0, end - start)) + '）';
  }

  function setSaveEnabled(enabled) {
    if (S.exporting) {
      ui.saveBtn.disabled = true;
      return;
    }
    ui.saveBtn.disabled = !enabled;
  }

  // ===================== 「同时保存音频」勾选项 =====================

  /**
   * 按运行时探测结果刷新勾选项文案与可用性。
   * 默认走内置 MP3 编码器（vendor/lamejs.min.js）；该通路不可用时由
   * YRAudioExport 的 MediaRecorder 候选链兜底，因此文案必须显示**真实扩展名**，
   * 不做无法兑现的承诺。
   */
  function refreshAudioOption() {
    const helper = window.YRAudioExport;
    const target = helper ? helper.pickFormat() : null;

    if (!target) {
      ui.audioChk.checked = false;
      ui.audioChk.disabled = true;
      ui.audioLabel.textContent = '同时保存音频（不支持）';
      ui.audioOpt.title = '未检测到可用的音频编码器，本次只保存视频。';
      return;
    }

    ui.audioChk.checked = !!S.saveAudio;
    ui.audioChk.disabled = !!S.exporting;
    ui.audioLabel.textContent = '同时保存音频（.' + target.ext + '）';
    ui.audioOpt.title =
      '保存视频的同时，把所选区间的原声单独提取为一个 ' +
      target.ext.toUpperCase() +
      ' 音频文件（' +
      target.label +
      '，与视频同名、另存不覆盖）。' +
      (target.ext === 'mp3' ? '' : '当前环境未能启用内置 MP3 编码器，这里输出的是同源可用格式。');
  }

  /** 勾选状态变化：记住偏好，下次打开编辑窗口沿用 */
  function onAudioToggle() {
    S.saveAudio = !!ui.audioChk.checked;
    if (window.YRAudioExport) window.YRAudioExport.writePref(S.saveAudio);
  }

  // ===================== 「生成 TXT / SRT 字幕」勾选项 =====================
  //
  // 与「同时保存音频」的关键差别：字幕依赖 Chrome 的**端上识别语言包**，而语言包
  // 可能尚未安装。因此勾选 / 换语言 / 点保存这三个入口都要先过一遍语言包检查，
  // 未就绪时用同一个模态框把「为什么」和「怎么办」讲清楚，绝不静默失败。

  /** 语言包检查 / 安装是否进行中（期间禁用相关控件，避免并发操作同一状态） */
  let subtitleBusy = false;
  /** 勾选 / 换语言流程的去重序号：异步回调只认最后一次发起的那一轮 */
  let subtitleSeq = 0;
  /** 是否正在做导出前置校验（校验期间再次点击保存不应重复进入导出） */
  let exportStarting = false;

  /** 语言包下载：状态复核间隔 / 「状态无变化」提示阈值 / 成功态停留时长（ms） */
  const INSTALL_POLL_MS = 1500;
  const INSTALL_STALL_HINT_MS = 120000;
  const INSTALL_SUCCESS_HOLD_MS = 1600;

  /** 语言包下载的阶段指示（下标即阶段序号） */
  const INSTALL_STEPS = ['检查语言包', '下载语言包', '校验可用性'];

  /** available() 返回的状态 → 面向用户的中文说明 */
  const INSTALL_STATE_TEXT = {
    downloadable: '待下载',
    downloading: '下载中',
    available: '已就绪',
    unavailable: '不可用',
    unsupported: '不支持',
    error: '检测异常',
  };

  /** 语言展示名（找不到则原样返回语言码） */
  function langLabel(lang) {
    const helper = window.YRSubtitleExport;
    return helper ? helper.langLabel(lang) : String(lang || '');
  }

  /**
   * 按运行时可探测能力刷新勾选项文案与可用性。
   * 不可用时直接禁用并说明原因 —— 不做无法兑现的承诺（与音频勾选项同款策略）。
   */
  function refreshSubtitleOption() {
    const helper = window.YRSubtitleExport;
    const probed = helper ? helper.probe() : { ok: false, reason: '字幕模块未加载' };
    S.subtitleSupported = probed.ok;

    if (!probed.ok) {
      ui.subtitleChk.checked = false;
      S.saveSubtitle = false;
      ui.subtitleChk.disabled = true;
      ui.subtitleLangSel.disabled = true;
      ui.subtitlePackBtn.disabled = true;
      ui.subtitleLabel.textContent = '生成 TXT / SRT 字幕（不支持）';
      ui.subtitleOpt.title = probed.reason + '。该能力需要较新的 Chrome（端上语音识别 + 语言包管理）。';
      return;
    }

    ui.subtitleChk.checked = !!S.saveSubtitle;
    ui.subtitleChk.disabled = !!S.exporting || subtitleBusy;
    ui.subtitleLangSel.disabled = !!S.exporting || subtitleBusy;
    ui.subtitlePackBtn.disabled = !!S.exporting || subtitleBusy;
    ui.subtitleLabel.textContent = '生成 TXT / SRT 字幕';
    ui.subtitleOpt.title =
      '保存视频的同时，用本机（端上）语音识别把所选区间的语音转成 .srt 与 .txt 两个字幕文件' +
      '（与视频同名、另存不覆盖）。识别全程在本机完成、音频不上传；时间码为近似值。';
  }

  /** 填充语言下拉框（编辑窗口生命周期内只需一次） */
  function buildLangOptions() {
    const helper = window.YRSubtitleExport;
    const list = helper ? helper.LANGS : [];
    ui.subtitleLangSel.textContent = '';
    for (const item of list) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.label;
      ui.subtitleLangSel.appendChild(option);
    }
    if (list.some((item) => item.id === S.subtitleLang)) ui.subtitleLangSel.value = S.subtitleLang;
  }

  // ---- 模态框（语言包提示 / 下载 / 下载进度） ----

  /** 当前模态框的 resolve（null = 未打开或由进度对话框接管） */
  let modalResolve = null;
  /** 模态框被关闭时的同步通知（下载进度对话框用它感知「用户不想再等」） */
  let modalCloseHook = null;

  function setLangModalNote(text, kind) {
    ui.mNote.textContent = text || '';
    ui.mNote.className = 'ed-modal-note' + (kind === 'ok' ? ' is-ok' : kind === 'err' ? ' is-err' : '');
  }

  /**
   * 设置进度条状态。
   * @param {number|null} ratio 0..1 = 确定进度；null = 不确定进度（往返扫动）
   */
  function setBar(ratio) {
    const determinate = typeof ratio === 'number';
    ui.mBar.classList.toggle('is-indeterminate', !determinate);
    ui.mBarFill.style.width = determinate ? Math.round(clamp(ratio, 0, 1) * 100) + '%' : '36%';
  }

  /** 渲染阶段指示：index 之前为已完成、index 为进行中、之后为未开始 */
  function renderSteps(index) {
    ui.mSteps.textContent = '';
    INSTALL_STEPS.forEach((label, i) => {
      const li = document.createElement('li');
      li.className = 'ed-step';
      li.dataset.state = i < index ? 'done' : i === index ? 'active' : 'todo';
      li.textContent = label;
      ui.mSteps.appendChild(li);
    });
  }

  /** 清掉「下载进度」装饰，避免残留到下一个对话框 */
  function resetModalChrome() {
    ui.mProgress.hidden = true;
    ui.mSteps.textContent = '';
    ui.mMeta.textContent = '';
    setBar(null);
  }

  /** 关闭模态框并把用户选择交回等待方（幂等） */
  function resolveLangModal(value) {
    ui.modal.hidden = true;
    resetModalChrome();
    const hook = modalCloseHook;
    const resolve = modalResolve;
    modalCloseHook = null;
    modalResolve = null;
    if (hook) hook(value);
    if (resolve) resolve(value);
  }

  /**
   * 打开模态框并等待用户选择。
   * @param {{title: string, desc?: string, note?: string, noteKind?: 'ok'|'err',
   *          actions: Array<{label: string, value: string, primary?: boolean}>}} opts
   * @returns {Promise<string>} 被点击项的 value（Esc 等同于 'cancel'）
   */
  function openLangModal(opts) {
    // 正常不会并发打开（调用处均已 await）；真发生则先按「取消」收掉上一个，避免 Promise 悬挂
    if (!ui.modal.hidden) resolveLangModal('cancel');
    ui.mTitle.textContent = opts.title || '';
    ui.mDesc.textContent = opts.desc || '';
    setLangModalNote(opts.note, opts.noteKind);
    resetModalChrome();
    ui.mActions.textContent = '';
    for (const action of opts.actions || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ed-btn ' + (action.primary ? 'ed-btn-primary' : 'ed-btn-ghost');
      btn.textContent = action.label;
      btn.addEventListener('click', () => resolveLangModal(action.value));
      ui.mActions.appendChild(btn);
    }
    ui.modal.hidden = false;
    // 焦点落到主按钮：Enter 可直接确认，Esc 由全局快捷键处理
    const primary = ui.mActions.querySelector('.ed-btn-primary') || ui.mActions.lastElementChild;
    if (primary && typeof primary.focus === 'function') primary.focus();
    return new Promise((resolve) => {
      modalResolve = resolve;
    });
  }

  /**
   * 打开「正在下载语言包」进度对话框。
   *
   * 【为什么没有百分比 / 网速】`SpeechRecognition.install()` 既没有进度事件，也不返回
   * 已下载字节数与总大小，中间过程对调用方完全不可见（只有最终 resolve 一个布尔值）。
   * 因此这里**不伪造百分比**，而是把能拿到的真实信号全部摆出来，让用户一眼看出
   * 「在下载」而不是「卡死了」：
   *   1. 不确定进度条（往返扫动）—— 立刻表明「正在进行」；
   *   2. 阶段指示（检查语言包 → 下载语言包 → 校验可用性）；
   *   3. 持续走动的「已用时」计时；
   *   4. 每 1.5s 一次 available() 复核的计数与「距上次复核多久」，并显示浏览器报告的状态。
   *
   * @param {{title?: string, desc: string, note?: string}} opts
   * @returns {{canceled: Promise<void>, setStep: Function, setMeta: Function,
   *            setNote: Function, finish: Function}}
   */
  function openDownloadModal(opts) {
    if (!ui.modal.hidden) resolveLangModal('cancel');

    const canceled = { promise: null, resolve: null };
    canceled.promise = new Promise((resolve) => {
      canceled.resolve = resolve;
    });

    ui.mTitle.textContent = opts.title || '正在下载语音识别语言包';
    ui.mDesc.textContent = opts.desc || '';
    ui.mActions.textContent = '';
    ui.mProgress.hidden = false;
    renderSteps(1); // 阶段 0（检查）已完成，当前处于阶段 1（下载）
    setBar(null);
    ui.mMeta.textContent = '';
    setLangModalNote(
      opts.note ||
        'Chrome 未提供字节级下载进度，因此无法显示百分比或网速；下面的计时与状态检测用于表明下载确实在进行。',
      ''
    );

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ed-btn ed-btn-ghost';
    cancelBtn.textContent = '取消等待';
    cancelBtn.addEventListener('click', () => resolveLangModal('cancel'));
    ui.mActions.appendChild(cancelBtn);

    ui.modal.hidden = false;
    if (typeof cancelBtn.focus === 'function') cancelBtn.focus();

    // 本对话框用 canceled 交付「用户不想再等」，因此不占用 modalResolve；
    // 任何关闭方式（Esc / 取消等待）都通过 modalCloseHook 通知下载流程。
    modalResolve = null;
    modalCloseHook = () => canceled.resolve();

    return {
      canceled: canceled.promise,
      setStep: (index) => renderSteps(index),
      setMeta: (text) => {
        ui.mMeta.textContent = text || '';
      },
      setNote: (text, kind) => setLangModalNote(text, kind),
      /** 成功态：进度条走满、阶段全部打勾、主按钮变成「完成」 */
      finish: (text) => {
        setBar(1);
        renderSteps(INSTALL_STEPS.length);
        setLangModalNote(text, 'ok');
        ui.mActions.textContent = '';
        const doneBtn = document.createElement('button');
        doneBtn.type = 'button';
        doneBtn.className = 'ed-btn ed-btn-primary';
        doneBtn.textContent = '完成';
        doneBtn.addEventListener('click', () => resolveLangModal('ok'));
        ui.mActions.appendChild(doneBtn);
        if (typeof doneBtn.focus === 'function') doneBtn.focus();
      },
    };
  }

  /**
   * 确保指定语言的端上语言包已就绪（勾选、换语言、点保存三个入口共用）。
   *   available         → 直接就绪
   *   downloadable/ing  → 弹模态框询问是否下载，同意则安装并以 available() 复核
   *   unavailable       → 弹模态框告知本机没有该语言的端上模型（无法下载）
   *   unsupported/error → 弹模态框告知具体原因
   * @param {string} lang 语言码
   * @param {number|null} seq 调用方序号；与最新序号不一致时不再弹窗（旧流程已作废）
   * @returns {Promise<boolean>} 是否可用于本次导出
   */
  async function ensureLangReady(lang, seq) {
    const helper = window.YRSubtitleExport;
    if (!helper) return false;
    const stale = () => seq !== null && seq !== undefined && seq !== subtitleSeq;

    setStatus('正在检查语音识别语言包…');
    let state;
    try {
      state = await helper.checkLang(lang);
    } catch (err) {
      state = { state: 'error', error: String((err && err.message) || err) };
    }
    if (stale()) return false;

    if (state.state === 'available') {
      // available() 在部分 Chrome 上不可靠：语言包显示已就绪，但端上识别 start()
      // 实际起不来（Chrome 已知缺陷，见 DESIGN 4.10.7）。这里用「真启动」验证兜底，
      // 绝不让用户白等一整轮导出后才发现一个 .srt / .txt 都产不出来。
      setStatus('正在验证端上识别是否可用…');
      let startCheck;
      try {
        startCheck = await helper.verifyStart(lang);
      } catch (err) {
        startCheck = { ok: false, reason: String((err && err.message) || err) };
      }
      if (stale()) return false;
      if (startCheck.ok) {
        setStatus('');
        return true;
      }
      setStatus('');
      const switchLang = await openLangModal({
        title: '端上识别无法启动',
        desc: '「' + langLabel(lang) + '」的语言包虽显示已就绪，但端上识别无法实际启动。',
        note:
          startCheck.reason + '。这是 Chrome 的已知缺陷：端上识别目前仅对 English (US) 完全可用。' +
          '可以把识别语言切换为 English (US) 后重试，或取消勾选只保存视频 / 音频。' +
          '若怀疑是语言包本身损坏（例如上次下载被中断），可点「重新下载语言包」重新请求安装 —— ' +
          '注意 Chrome 未提供删除语言包的接口，要彻底移除需在 Chrome 设置中操作：' +
          (helper.PACK_SETTINGS_URL || '') + '（无障碍功能 → 实时字幕 → 管理语言）。',
        noteKind: 'err',
        actions: [
          { label: '知道了', value: 'close' },
          { label: '重新下载语言包', value: 'reinstall', primary: true },
        ],
      });
      // 重装成功即等于本入口校验通过，直接放行本次导出，避免用户再勾一次
      if (switchLang === 'reinstall') {
        const fixed = await runLangInstall(lang, seq, 'reinstall');
        if (fixed) return true;
      }
      return false;
    }

    if (state.state === 'unsupported') {
      setStatus('');
      await openLangModal({
        title: '无法生成字幕',
        desc: helper.probe().reason || '当前浏览器不支持端上语音识别。',
        note: '字幕依赖 Chrome 的端上（本机离线）语音识别与语言包管理接口。本项目不会改用云端识别，因此不会把音频上传到任何服务。',
        actions: [{ label: '知道了', value: 'close', primary: true }],
      });
      return false;
    }

    if (state.state === 'unavailable') {
      setStatus('');
      await openLangModal({
        title: '该语言暂不支持本机识别',
        desc: '本机没有可用于「' + langLabel(lang) + '」的端上识别语言包，无法在本机离线生成字幕。',
        note: '可以换一个语言后再试；或取消勾选，只保存视频 / 音频。',
        noteKind: 'err',
        actions: [{ label: '知道了', value: 'close', primary: true }],
      });
      return false;
    }

    if (state.state === 'error') {
      setStatus('');
      await openLangModal({
        title: '语言包检查失败',
        desc: '未能确认「' + langLabel(lang) + '」的端上识别语言包状态。',
        note: state.error || '请稍后重试。',
        noteKind: 'err',
        actions: [{ label: '知道了', value: 'close', primary: true }],
      });
      return false;
    }

    // downloadable / downloading：需要下载语言包
    const choice = await openLangModal({
      title: '需要下载语音识别语言包',
      desc:
        '本机还没有安装「' + langLabel(lang) + '」的端上识别语言包。语言包由 Chrome 提供，' +
        '下载一次后即可离线使用；识别全程在本机进行，音频不会上传到任何服务。',
      note:
        state.state === 'downloading'
          ? '检测到该语言包正在下载中：点击「下载并安装」会等它完成，不会重复下载。'
          : '语言包大小与下载耗时由 Chrome 决定。下载期间会显示不确定进度条与已用时（Chrome 不提供字节级进度，无法给出百分比或网速）；也可以随时取消等待，浏览器会继续在后台完成下载。',
      actions: [
        { label: '取消', value: 'cancel' },
        { label: '下载并安装', value: 'install', primary: true },
      ],
    });
    if (stale()) return false;
    if (choice !== 'install') return false;
    return runLangInstall(lang, seq);
  }

  /**
   * 下载并安装语言包（下载期间给出真实存活信号，失败可重试）；返回语言包是否最终就绪。
   *
   * 【为什么是「不确定进度」而不是百分比】`SpeechRecognition.install()` 没有进度事件，
   * 也拿不到已下载字节数与总大小，唯一的完成通知是最终 resolve 一个布尔值。
   * 因此这里用 available() 复核 + 计时来证明「仍在下载」，绝不伪造进度。
   *
   * @param {string} lang 语言码
   * @param {number|null} seq 调用方序号
   * @param {'install'|'reinstall'} [mode] install = 首次安装；reinstall = 重装（会额外做一次
   *        「真启动」验证，见 YRSubtitleExport.reinstallLang）
   */
  async function runLangInstall(lang, seq, mode) {
    const helper = window.YRSubtitleExport;
    const reinstalling = mode === 'reinstall';
    subtitleBusy = true;
    refreshSubtitleOption();
    setStatus((reinstalling ? '正在重新下载「' : '正在下载「') + langLabel(lang) + '」语言包…');

    const startedAt = Date.now();
    /** 下载期间的存活统计：复核次数 / 最近复核时刻 / 浏览器报告的状态 / 状态最后一次变化时刻 */
    const stats = { checks: 0, lastCheckAt: 0, lastState: '', lastChangeAt: Date.now(), stalled: false };
    let alive = true;

    const modal = openDownloadModal({
      title: reinstalling ? '正在重装语音识别语言包' : '正在下载语音识别语言包',
      desc: reinstalling
        ? '正在重新向 Chrome 请求「' + langLabel(lang) + '」的端上识别语言包，' +
          '安装后会再执行一次「真启动」验证（以能否真正启动为准，而不只是 Chrome 报告的「已就绪」）。'
        : '本机还没有安装「' + langLabel(lang) + '」的端上识别语言包。语言包由 Chrome 提供，' +
          '下载完成后即可离线使用；识别全程在本机进行，音频不会上传到任何服务。',
    });

    /** 把「已用时 / 复核次数 / 浏览器状态」三行真实信号写进对话框 */
    const renderMeta = () => {
      const elapsed = Math.round((Date.now() - startedAt) / 1000);
      const parts = ['已用时 ' + fmtClock(elapsed)];
      if (stats.checks) {
        const since = Math.round((Date.now() - stats.lastCheckAt) / 1000);
        parts.push('状态复核 ' + stats.checks + ' 次（最近 ' + since + ' 秒前）');
      }
      if (stats.lastState) {
        parts.push('浏览器报告：' + (INSTALL_STATE_TEXT[stats.lastState] || stats.lastState));
      }
      modal.setMeta(parts.join(' · '));
    };

    // 1s 节拍：计时文案持续走动（这是「没卡死」最直观的证据），并在长时间无状态变化时给出提醒
    const timer = window.setInterval(() => {
      if (!alive) return;
      renderMeta();
      const stalledMs = Date.now() - stats.lastChangeAt;
      if (!stats.stalled && stalledMs > INSTALL_STALL_HINT_MS) {
        stats.stalled = true;
        modal.setNote(
          '已超过 ' + Math.round(stalledMs / 1000) + ' 秒没有任何状态变化：可能网络较慢，' +
            '也可能下载被系统策略挂起。可以继续等待，或取消后重试。',
          'err'
        );
      }
    }, 1000);
    renderMeta();

    // 独立于 install() 的复核循环：这是唯一能看到「浏览器此刻在做什么」的渠道，
    // 同时驱动阶段指示。真正的完成判定仍在 installLang() 内部（安装后复核 available()）。
    let polling = false;
    const poller = (async () => {
      while (alive) {
        await sleep(INSTALL_POLL_MS);
        if (!alive || polling) continue;
        polling = true;
        try {
          const current = await helper.checkLang(lang);
          if (!alive) break;
          stats.checks += 1;
          stats.lastCheckAt = Date.now();
          if (current.state !== stats.lastState) {
            stats.lastState = current.state;
            stats.lastChangeAt = Date.now();
            // 状态有变化 = 下载确实在推进，撤掉可能存在的「停滞」告警
            if (stats.stalled) {
              stats.stalled = false;
              modal.setNote(
                'Chrome 未提供字节级下载进度，因此无法显示百分比或网速；下面的计时与状态检测用于表明下载确实在进行。',
                ''
              );
            }
            // 语言包已经可用（例如安装实际已完成）：把阶段推进到「校验可用性」
            if (current.state === 'available') modal.setStep(2);
          }
          renderMeta();
        } catch (err) {
          /* 复核失败不影响安装主流程 */
        } finally {
          polling = false;
        }
      }
    })();

    const installTask = (async () => {
      try {
        return reinstalling ? await helper.reinstallLang(lang) : await helper.installLang(lang);
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    })();

    // 用户点「取消等待」时立刻交回界面：下载本身无法中止，浏览器会继续完成，
    // 因此改为在后台等结果并写回状态栏（不占用模态框，也不阻塞勾选项）。
    const outcome = await Promise.race([
      installTask.then((result) => ({ type: 'done', result })),
      modal.canceled.then(() => ({ type: 'cancel' })),
    ]);

    alive = false;
    window.clearInterval(timer);
    await poller;
    subtitleBusy = false;
    if (seq !== null && seq !== undefined && seq !== subtitleSeq) return false;
    refreshSubtitleOption();

    if (outcome.type === 'cancel') {
      resolveLangModal('cancel'); // 幂等：用户自己关掉的也已关闭
      setStatus('');
      installTask.then((result) => {
        // 后台下载完成时补一条提示，让用户知道现在可以继续了
        // （勾选流程被取消 → 提示可重新勾选；保存前校验被取消 → 提示可重新点保存）
        if (result && result.ok && !S.exporting) {
          const done = reinstalling ? '语言包已在后台重新下载并验证通过' : '语言包已在后台安装完成';
          setStatus(
            S.saveSubtitle ? done + '，可以重新点击「保存并替换原文件」。' : done + '，可重新勾选「生成 TXT / SRT 字幕」。',
            'ok'
          );
        }
      });
      return false;
    }

    const result = outcome.result;
    if (result && result.ok) {
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      modal.finish(
        reinstalling
          ? '「' + langLabel(lang) + '」语言包已重新下载，并通过「真启动」验证（用时 ' + fmtClock(seconds) + '）。'
          : '语言包安装完成（用时 ' + fmtClock(seconds) + '），保存时将同时生成 TXT / SRT 字幕。'
      );
      // 停留片刻让用户看到成功态；期间点「完成」可立即收起（resolveLangModal 幂等）
      await sleep(INSTALL_SUCCESS_HOLD_MS);
      resolveLangModal('ok');
      setStatus(
        reinstalling
          ? '「' + langLabel(lang) + '」语言包已重新下载并验证通过。'
          : '语言包已安装完成，保存时将同时生成 TXT / SRT 字幕。',
        'ok'
      );
      return true;
    }

    resolveLangModal('ok');
    setStatus('');
    const retry = await openLangModal({
      title: reinstalling ? '语言包重装失败' : '语言包安装失败',
      desc: (reinstalling ? '未能重新下载并验证「' : '未能安装「') + langLabel(lang) + '」的端上识别语言包。',
      note:
        (result && result.error) ||
        '可稍后重试；也可先在 Chrome 设置中确认该语言是否提供端上识别模型。',
      noteKind: 'err',
      actions: [
        { label: '取消', value: 'cancel' },
        { label: '重试', value: 'retry', primary: true },
      ],
    });
    // 重试由用户点击驱动，不会自动打转
    if (retry === 'retry') return runLangInstall(lang, seq, mode);
    return false;
  }

  /**
   * 勾选 / 取消「生成 TXT / SRT 字幕」。
   * 勾选时先乐观勾上（让语言包下载期间界面保持「已选择」），语言包未就绪则回退勾选状态，
   * 保证「界面显示已勾选」与「偏好已写入」始终一致。
   */
  async function onSubtitleToggle() {
    if (subtitleBusy) return; // 检查 / 安装进行中控件已禁用，这里仅作防御
    const seq = ++subtitleSeq;

    if (!ui.subtitleChk.checked) {
      S.saveSubtitle = false;
      if (window.YRSubtitleExport) window.YRSubtitleExport.writePref(false);
      refreshSubtitleOption();
      setStatus('');
      return;
    }

    S.saveSubtitle = true;
    refreshSubtitleOption();
    const ready = await ensureLangReady(S.subtitleLang, seq);
    if (seq !== subtitleSeq) return;

    if (ready) {
      if (window.YRSubtitleExport) window.YRSubtitleExport.writePref(true);
    } else {
      S.saveSubtitle = false;
      if (window.YRSubtitleExport) window.YRSubtitleExport.writePref(false);
      // 勾选被撤回时必须在状态栏留下原因：否则用户会以为「已勾上」，保存后却既没有
      // 字幕文件、也没有任何字幕相关提示（失败被静默吞掉，无从排查）。
      setStatus('未启用字幕：' + langLabel(S.subtitleLang) + ' 语言包未就绪，可重新勾选重试。', 'err');
    }
    refreshSubtitleOption();
  }

  /** 切换识别语言：记住偏好；已勾选时重新走语言包检查，未就绪则撤销勾选 */
  async function onSubtitleLangChange() {
    S.subtitleLang = ui.subtitleLangSel.value;
    if (window.YRSubtitleExport) window.YRSubtitleExport.writeLangPref(S.subtitleLang);
    if (!S.saveSubtitle || subtitleBusy) return;

    const seq = ++subtitleSeq;
    const ready = await ensureLangReady(S.subtitleLang, seq);
    if (seq !== subtitleSeq) return;
    if (ready) return;

    S.saveSubtitle = false;
    if (window.YRSubtitleExport) window.YRSubtitleExport.writePref(false);
    refreshSubtitleOption();
  }

  /**
   * 尝试代开 Chrome 设置页（语言包管理）。
   *
   * 【为什么要兜底】`chrome://` 页面并不总能由扩展代开（Chrome 可能拒绝这次跳转）。
   * 因此跳转失败时不做任何「已帮你打开」的声称，只把地址留给用户手动粘贴 ——
   * 提示文案里始终带完整地址，不依赖这个跳转是否成功。
   */
  function openPackSettings(url) {
    if (!url) return;
    try {
      if (chrome && chrome.tabs && chrome.tabs.create) {
        chrome.tabs.create({ url }, () => {
          if (chrome.runtime && chrome.runtime.lastError) {
            setStatus('Chrome 拒绝了自动打开设置页，请手动在地址栏打开：' + url, 'err');
          }
        });
        return;
      }
    } catch (err) {
      /* 落到下面的手动提示 */
    }
    setStatus('请在地址栏手动打开：' + url, 'err');
  }

  /**
   * 「重装语言包」：重新下载当前语言的端上语言包，并重新做一次「真启动」验证。
   *
   * 【为什么不是「删除语言包」】Chrome 没有删除语言包的接口 —— Web Speech API 的端上
   * 识别能力只有 `available()`（查询）与 `install()`（安装），没有卸载方法，扩展无法移除
   * 已安装的语言包，只能重新请求安装（见 DESIGN 4.10.7）。要彻底删除，唯一的途径是
   * Chrome 自己的语言包管理页，因此这里同时给出该页面的入口，绝不做一个删不掉东西的假按钮。
   */
  async function onSubtitlePackClick() {
    if (S.exporting || exportStarting || subtitleBusy) return;
    const helper = window.YRSubtitleExport;
    if (!helper) return;

    const settingsUrl = helper.PACK_SETTINGS_URL || '';
    const choice = await openLangModal({
      title: '重装语音识别语言包',
      desc:
        '将重新向 Chrome 请求「' + langLabel(S.subtitleLang) + '」的端上识别语言包，' +
        '并重新验证它能否真正启动（以实际能否进入识别为准，而不只是 Chrome 报告的「已就绪」）。',
      note:
        'Chrome 未提供删除语言包的接口：SpeechRecognition 只有 available() 与 install()，没有卸载方法，' +
        '所以本扩展无法直接删除已安装的语言包，这里做的是「重新请求安装」，而不是「先删再装」。' +
        (settingsUrl
          ? '若要彻底移除后再重装，请在 Chrome 的「设置 → 无障碍功能 → 实时字幕 → 管理语言」中移除，' +
            '或手动在地址栏打开：' + settingsUrl + '。'
          : '若要彻底移除后再重装，请在 Chrome 的「设置 → 无障碍功能 → 实时字幕 → 管理语言」中操作。'),
      actions: [
        { label: '取消', value: 'cancel' },
        { label: '打开 Chrome 设置', value: 'settings' },
        { label: '重新下载并验证', value: 'reinstall', primary: true },
      ],
    });

    if (choice === 'settings') {
      openPackSettings(settingsUrl);
      return;
    }
    if (choice !== 'reinstall') return;
    await runLangInstall(S.subtitleLang, ++subtitleSeq, 'reinstall');
  }

  async function runExport() {
    if (S.exporting || exportStarting) return;

    const { start, end } = bar.getRange();
    // 本次要产出的附加文件（视频之外）在导出开始时一次性确定，中途不再改变，
    // 避免用户在半途改勾选导致「界面显示」与「实际产物」不一致。
    const wantAudio = !!ui.audioChk.checked;
    const wantSubtitle = !!(S.subtitleSupported && ui.subtitleChk.checked);

    // 字幕前置校验：语言包未就绪就**不进入导出**。导出要把选区实时播放一遍，
    // 代价很高，不能等录完才发现缺语言包；这里复用同一个模态框完成下载 / 说明。
    if (wantSubtitle) {
      exportStarting = true;
      setSaveEnabled(false);
      let ready = false;
      try {
        ready = await ensureLangReady(S.subtitleLang, null);
      } catch (err) {
        ready = false;
      } finally {
        exportStarting = false;
      }
      if (!ready) {
        setStatus('已取消保存：字幕语言包未就绪。', 'err');
        refreshSaveState();
        return;
      }
    }

    // 记录本次是否为「真裁剪」：未拖动竖线时区间即整段，导出结果就是完整视频
    const trimmed = rangeIsTrimmed();
    // 取用户指定的基础文件名（不含扩展名；视频与音频同名），并把归一化结果回填输入框
    const targetName = normalizeSaveName(ui.nameInput.value, S.filename);
    ui.nameInput.value = targetName;
    S.exporting = true;
    ui.exportBox.hidden = false;
    setExportProgress(0);
    ui.playBtn.disabled = true;
    ui.audioChk.disabled = true;
    ui.nameInput.disabled = true;
    refreshSubtitleOption(); // 勾选项与语言选择随导出状态禁用
    setSaveEnabled(false);
    setStatus('');
    if (!videoEl.paused) videoEl.pause();

    // AudioContext 必须在用户点击手势内同步创建并恢复，规避自动播放策略
    let audioCtx = null;
    try {
      const Ctor = window.AudioContext || window['webkitAudioContext'];
      if (Ctor) {
        audioCtx = new Ctor();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      }
    } catch (err) {
      audioCtx = null;
    }

    const result = await window.YRExporter.exportClip({
      blobUrl: S.objectUrl,
      start,
      end,
      filename: targetName,
      originalName: S.filename,
      audioContext: audioCtx,
      exportAudio: wantAudio,
      exportSubtitle: wantSubtitle,
      subtitleLang: S.subtitleLang,
      onProgress: (ratio) => setExportProgress(ratio),
    });

    S.exporting = false;
    ui.exportBox.hidden = true;
    ui.playBtn.disabled = false;
    ui.audioChk.disabled = false;
    ui.nameInput.disabled = false;
    refreshSubtitleOption();

    if (result && result.ok) {
      S.saved = true;
      // 保存成功后，本次的实际文件名成为后续保存的基准（再次保存即覆盖它）
      const savedName = result.savedFilename || targetName;
      if (savedName !== S.filename) {
        S.filename = savedName;
        ui.fileName.textContent = savedName;
        ui.fileName.title = savedName;
      }
      ui.nameInput.value = normalizeSaveName(savedName, S.filename);
      const savedLabel = result.overwritten
        ? '已保存并替换原文件：'
        : trimmed
          ? '已裁剪并保存：'
          : '已保存完整视频：';
      const parts = [savedLabel + savedName];
      const audio = result.audio;
      if (audio && audio.ok) parts.push('音频已保存：' + audio.filename);
      // 视频成功但音频失败 / 无声退化：如实说明原因，不把整体判为失败
      // （无声退化时音频必然也拿不到，只提示一次即可，避免文案重复）
      const audioFailed = !!(audio && !audio.ok);
      if (audioFailed && !result.silent) parts.push('音频未导出（' + audio.error + '）');
      // 字幕同属附加产物：整体成功但有个别文件写入失败时也要说明（error 字段非空）
      const subtitle = result.subtitle;
      const subtitleSoftFail = !!(subtitle && subtitle.ok && subtitle.error);
      if (subtitle && subtitle.ok) {
        parts.push(
          '字幕已保存：' + subtitle.files.join('、') + (subtitleSoftFail ? '（' + subtitle.error + '）' : '')
        );
      }
      const subtitleFailed = !!(subtitle && !subtitle.ok);
      if (subtitleFailed) parts.push('字幕未生成（' + subtitle.error + '）');
      // 勾了字幕却连 subtitle 字段都没有：说明本次导出根本没有执行字幕识别步骤
      // （勾选状态/能力判断在导出开始时被改写）。绝不能让这种情况静默通过。
      if (wantSubtitle && !subtitle) parts.push('字幕未生成（本次导出未执行字幕识别，请重新勾选后再试）');
      if (result.silent) parts.push('浏览器拦截了带声播放，本次为无声导出');
      const softFail = audioFailed || subtitleFailed || subtitleSoftFail;
      setStatus(parts.join('；'), softFail || result.silent ? '' : 'ok');
      ui.closeBtn.textContent = '完成';
      refreshSaveState();
    } else {
      setStatus((trimmed ? '裁剪失败：' : '保存失败：') + ((result && result.error) || '未知错误'), 'err');
      refreshSaveState();
    }
  }

  // ===================== 关闭 / 兜底选文件 =====================

  /** 尝试脚本关闭；个别环境 window.close 被拦截时用 chrome.windows 移除自身窗口兜底 */
  function closeSelf() {
    try {
      window.close();
    } catch (err) {
      /* 走到兜底 */
    }
    window.setTimeout(() => {
      try {
        if (!window.closed && chrome.windows) {
          chrome.windows.getCurrent((win) => {
            if (win && typeof win.id === 'number') chrome.windows.remove(win.id);
          });
        }
      } catch (err) {
        /* ignore */
      }
    }, 300);
  }

  async function closeEditor() {
    if (S.exporting) {
      setStatus('正在导出，请等待完成后再关闭。', 'err');
      return;
    }
    if (!S.saved && rangeIsTrimmed()) {
      if (!window.confirm('裁剪尚未保存。关闭窗口将丢弃本次选区设置（原文件不变）。确定关闭吗？')) return;
    }
    if (S.objectUrl) {
      try {
        URL.revokeObjectURL(S.objectUrl);
      } catch (err) {
        /* ignore */
      }
    }
    closeSelf();
  }

  // ===================== 启动 =====================

  function wireEvents() {
    ui.playBtn.addEventListener('click', togglePlay);
    videoEl.addEventListener('click', togglePlay);
    ui.saveBtn.addEventListener('click', () => {
      if (S.exporting || !S.loaded || !S.filmReady) return;
      // 无论是否拖动过黄色竖线都要保存：改动过则保存裁剪区间，未改动则保存完整视频
      runExport();
    });
    ui.closeBtn.addEventListener('click', closeEditor);
    ui.audioChk.addEventListener('change', onAudioToggle);
    ui.subtitleChk.addEventListener('change', onSubtitleToggle);
    ui.subtitleLangSel.addEventListener('change', onSubtitleLangChange);
    ui.subtitlePackBtn.addEventListener('click', onSubtitlePackClick);
    // 键盘快捷键：空格 播放/暂停；←/→ 前后移动播放位置
    window.addEventListener('keydown', onKeyDown);
    // 松开空格也要拦截，避免浏览器再把空格当成“激活聚焦按钮”，导致播放状态被二次翻转
    window.addEventListener('keyup', (ev) => {
      if (ev.code === 'Space' && !isTypingTarget(ev.target)) ev.preventDefault();
    });
    window.addEventListener('beforeunload', (ev) => {
      if (!S.exporting) return;
      ev.preventDefault();
      ev.returnValue = '';
    });
    // 兜底：没有暂存视频时允许用户自行选择本地文件继续编辑
    ui.pickBtn.addEventListener('click', () => ui.picker.click());
    ui.picker.addEventListener('change', () => {
      const file = ui.picker.files && ui.picker.files[0];
      if (!file) return;
      ui.picker.value = '';
      loadAndSetup(file, file.name || defaultVideoName() + '.mp4');
    });
  }

  async function boot() {
    registerVideoEvents();
    wireEvents();
    ui.closeBtn.textContent = '取消';
    // 文件名输入框默认填入带时间戳的名字；载入已有视频时会被其真实文件名覆盖
    if (ui.nameInput) ui.nameInput.value = defaultVideoName();

    // 「同时保存音频」：读上次选择（默认勾选），再按运行时探测结果修正文案
    if (window.YRAudioExport) {
      try {
        S.saveAudio = (await window.YRAudioExport.readPref()) !== false;
      } catch (err) {
        S.saveAudio = true;
      }
    }
    refreshAudioOption();

    // 「生成 TXT / SRT 字幕」：先读语言与勾选偏好，再按运行时探测结果修正文案与可用性
    if (window.YRSubtitleExport) {
      try {
        S.subtitleLang = await window.YRSubtitleExport.readLangPref();
      } catch (err) {
        S.subtitleLang = window.YRSubtitleExport.pickDefaultLang();
      }
      try {
        S.saveSubtitle = (await window.YRSubtitleExport.readPref()) === true;
      } catch (err) {
        S.saveSubtitle = false;
      }
    }
    buildLangOptions();
    refreshSubtitleOption();

    // 优先读取「保存后暂存」的待裁剪视频
    let pending = null;
    try {
      pending = window.YRPendingVideo ? await window.YRPendingVideo.load() : null;
    } catch (err) {
      pending = null;
    }

    if (pending && pending.blob) {
      const meta = pending.meta || {};
      const filename = meta.filename || defaultVideoName() + '.mp4';
      let blob = pending.blob;
      
      // 修复：如果 File 对象丢失了 MIME 类型（OPFS 恢复常态），尝试从元数据修复
      if (!blob.type && meta.mime) {
        blob = new Blob([blob], { type: meta.mime });
      }

      dlog('启动自动加载暂存视频：' + filename);
      
      try {
        await loadAndSetup(blob, filename);
        // 不再立即清理 OPFS，因为裁剪、导出过程中仍需读取该 Blob（由 OPFS 支撑，删掉会导致 ERR_FILE_NOT_FOUND）
        // OPFS 的同名文件会在下次录制保存时自动被覆盖。
      } catch (err) {
        dlog('自动加载失败：' + err.message);
      }
      return;
    }

    // 暂存缺失：展示空态（可自行选择文件），并提示可能原因
    ui.loading.hidden = true;
    ui.empty.hidden = false;
    setStatus('未找到可裁剪的视频。可手动选择刚保存的本地视频文件。', '');
  }

  boot();
})();
