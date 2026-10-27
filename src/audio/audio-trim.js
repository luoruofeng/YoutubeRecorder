/**
 * audio/audio-trim.js —— 「声音裁剪」页面主逻辑（阶段十五）
 *
 * 【它解决什么】
 * 录制网页声音保存成 MP3 / WAV 之后，往往两头都留着几秒废话或静音。这里给出一张
 * 和视频裁剪同款的界面：一条可拖动的波形时间条 + 左右两个黄色把手，选好区间后按
 * **同格式**重新编码并覆盖下载目录里的那个原文件（或另存为新文件，见下方说明）。
 *
 * 【数据来源】
 * 优先读取 offscreen 录制成功后暂存到 OPFS 的音频（shared/pending-audio.js）；
 * 读不到（暂存失败 / 已被处理）时退化为让用户自行选择本地音频文件。
 * 裁剪页由 background 在保存成功后自动用 chrome.tabs.create 打开（新标签页）。
 *
 * 【职责边界】（与视频裁剪刻意保持同构）
 *   · 时间条 / 把手交互 → editor/trim-bar.js（同一套组件，波形由本文件画进它的画布）；
 *   · 波形与静音检测   → audio/audio-analysis.js（纯计算，不碰 DOM）；
 *   · 音量增强的计算   → audio/audio-gain.js（百分比 ↔ 增益、软膝限幅、峰值预估）；
 *   · 离线编码         → audio/audio-encode.js（复用 mp3-worker / wav-worker）；
 *   · 本文件只负责「读数据 → 画波形 → 选区间 → 试听 → 调音量 → 保存」这条串联。
 *
 * 【音量增强为什么"试听"和"保存"是同一套处理】
 * 试听走 Web Audio：MediaElementSource → GainNode（百分比换算的线性增益）
 * → WaveShaper（audio-gain 的软膝曲线）→ 扬声器；保存走离线编码：同一条软膝
 * 函数逐块作用于 PCM 后再交给编码 Worker。两边共用 audio/audio-gain.js 的同一个
 * softClip()，因此听到的就是写进文件的。滑块回到 0% 时完全不建立这条试听链，
 * 原始播放通路保持不变。
 *
 * 【为什么保存是重新编码而不是剪切字节】
 * MP3 是帧流，任意采样点切割需要解析帧头并重写 Xing/ID3 等元数据；浏览器没有这类
 * 工具，且 WAV 与 MP3 需要两套不同实现。而整段音频为画波形已经解码成 PCM，直接
 * 按采样点切片再交给现有编码 Worker 更精确（选区边界严格按采样点对齐）、更统一。
 *
 * 【覆盖原文件的判定】
 * 只有「录制产生的暂存音频」才允许覆盖（按钮文案即「保存并替换原文件」，且与视频
 * 裁剪一致：同格式同名才算覆盖）。用户手动选择的本地文件不在下载目录里，扩展也无权
 * 覆盖任意磁盘文件，因此另存为 `<原名>-trim.<ext>`，绝不静默改动原文件。
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const dlog = (...args) => console.log('[YR-AudioTrim]', ...args);

  /** 最小可保留时长（秒）：与 trim-bar 的 minSpan 一致，防止把区间拖到 0 */
  const MIN_SPAN = 0.1;

  /** 灵敏度偏好键（storage.sync，下次打开沿用） */
  const LEVEL_KEY = 'yrAudioSilenceLevel';

  /** 选区边界监视节拍（ms）：播放到选区末端即停 */
  const WATCH_MS = 80;

  /** 自动裁剪时两端保留的余量（秒）：避免字头字尾被切得生硬 */
  const SILENCE_PAD_SEC = 0.12;

  const ui = {
    fileName: $('file-name'),
    headHint: $('head-hint'),
    empty: $('empty'),
    pickBtn: $('btn-pick'),
    picker: $('file-picker'),
    loading: $('loading'),
    loadingText: $('loading-text'),
    playBtn: $('btn-play'),
    curTime: $('cur-time'),
    totalTime: $('total-time'),
    trimBar: $('trim-bar'),
    rangeLabel: $('range-label'),
    clipDur: $('clip-dur'),
    silenceLevel: $('silence-level'),
    autoBtn: $('btn-auto'),
    undoBtn: $('btn-undo'),
    gainBtn: $('btn-gain'),
    gainPanel: $('gain-panel'),
    gainSlider: $('gain-slider'),
    gainValue: $('gain-value'),
    gainDb: $('gain-db'),
    gainHint: $('gain-hint'),
    gainPresets: $('gain-presets'),
    progress: $('progress'),
    progressBar: $('progress-bar'),
    progressMeta: $('progress-meta'),
    cancelEncodeBtn: $('btn-cancel-encode'),
    status: $('status'),
    target: $('target'),
    saveBtn: $('btn-save'),
    closeBtn: $('btn-close'),
    audio: $('player'),
  };

  /** 页面状态 */
  const S = {
    blob: null, // 当前音频数据
    filename: '', // 当前音频文件名（覆盖保存时即目标文件名）
    mime: '',
    format: 'mp3', // 输出格式：与源文件一致（mp3 / wav）
    overwrite: false, // 保存时是否覆盖原文件（仅录制暂存音频为 true）
    source: 'local', // 'recording' | 'local'
    buffer: null, // 解码后的 AudioBuffer（波形 / 静音检测 / 编码共用）
    analysis: null, // 包络（audio-analysis.analyze 的结果）
    duration: 0,
    objectUrl: '',
    ready: false, // 数据已就绪、可交互
    encoding: false,
    saved: false, // 本次会话是否已成功保存过
    undoRange: null, // 「撤销自动裁剪」要恢复的区间
    decodeCtx: null, // 复用同一个 AudioContext 解码（Chrome 限制并发数量）
    watchTimer: 0,
    gainPercent: 0, // 音量增强百分比（0 = 原始音量，保存后归零）
    gainCurve: null, // 试听用的 WaveShaper 曲线（首次增强时生成并复用）
    preview: null, // 试听链路 { ctx, gainNode, shaper }（首次增强时才建立）
    peakCache: null, // 选区峰值缓存 { start, end, peak }（只随区间变化，与百分比无关）
  };

  /** 时间条实例（首次载入音频后创建） */
  let bar = null;

  // ===================== 通用工具 =====================

  /** 秒 → `MM:SS.d`（与视频裁剪的时间码口径一致） */
  function fmtTime(sec) {
    const val = Math.max(0, Number(sec) || 0);
    const m = Math.floor(val / 60);
    const s = val % 60;
    return String(m).padStart(2, '0') + ':' + s.toFixed(1).padStart(4, '0');
  }

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function errText(err) {
    return String((err && err.message) || err || '未知错误');
  }

  /** 路径 / 文件名里的最后一段（下载项给的是绝对路径） */
  function baseName(path) {
    const text = String(path || '');
    const parts = text.split(/[\\/]/);
    return parts[parts.length - 1] || text;
  }

  /** 取扩展名（小写，不含点）；无扩展名返回空串 */
  function extOf(name) {
    const m = /\.([A-Za-z0-9]+)\s*$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }

  /** 取不含扩展名的文件名主干 */
  function stemOf(name) {
    return String(name || '').replace(/\.[A-Za-z0-9]+\s*$/, '') || 'audio';
  }

  /** 由文件名 / MIME 推断输出格式（只认得本扩展产出的 MP3 / WAV） */
  function formatOfName(name, mime) {
    const ext = extOf(name);
    if (ext === 'mp3') return 'mp3';
    if (ext === 'wav') return 'wav';
    const type = String(mime || '').toLowerCase();
    if (type.indexOf('wav') >= 0 || type.indexOf('wave') >= 0) return 'wav';
    return 'mp3';
  }

  // ===================== 状态提示 =====================

  function setStatus(text, kind) {
    ui.status.textContent = text || '';
    ui.status.className =
      'ed-status' + (kind === 'ok' ? ' is-ok' : kind === 'err' ? ' is-err' : '');
  }

  function setLoading(text) {
    ui.loading.hidden = false;
    ui.loadingText.textContent = text || '正在准备音频…';
  }

  function hideLoading() {
    ui.loading.hidden = true;
  }

  // ===================== 波形绘制 =====================

  /** 重绘波形（窗口尺寸变化、载入新文件、切换数据后都要重画） */
  function paintWave() {
    if (!bar) return;
    const info = bar.layoutInfo();
    const ctx = info.ctx;
    const canvas = info.canvas;
    const dpr = info.dpr || 1;
    const W = canvas.width;
    const H = canvas.height;
    if (!W || !H) return;

    // 底色（与视频胶片一致的深色舞台）
    ctx.fillStyle = '#101010';
    ctx.fillRect(0, 0, W, H);

    const mid = H / 2;
    // 中线：无声段落与声波之间有一条淡淡的基准线，视觉上更容易对齐
    ctx.fillStyle = 'rgba(255, 255, 255, 0.10)';
    ctx.fillRect(0, Math.round(mid - Math.max(0.5, dpr / 2)), W, Math.max(1, Math.round(dpr)));

    if (!S.analysis) return;

    const slots = Math.max(24, Math.round(W / (1.8 * dpr)));
    const peaks = window.YRAudioAnalysis.bucketPeaks(S.analysis, slots);

    // 视觉增益：录音电平普遍偏低（峰值常在 0.1~0.4），归一化后才能看清起伏；
    // 上限 6 倍，避免把近乎无声的底噪放大成一片"满幅波形"。
    let max = 0;
    for (let i = 0; i < peaks.length; i++) if (peaks[i] > max) max = peaks[i];
    const gain = max > 0.02 ? Math.min(1 / max, 6) : 1;

    const slotW = W / slots;
    const barW = Math.max(1, slotW * 0.7);
    const offset = (slotW - barW) / 2;
    const half = Math.max(2, mid - Math.max(3 * dpr, H * 0.06));

    // 不取整坐标：让浏览器做亚像素抗锯齿，竖条之间是柔和的空隙而不是硬边条纹
    ctx.fillStyle = 'rgba(238, 238, 244, 0.72)';
    for (let i = 0; i < slots; i++) {
      const amp = Math.min(1, peaks[i] * gain);
      const h = Math.max(dpr / 2, amp * half);
      ctx.fillRect(i * slotW + offset, mid - h, barW, h * 2);
    }
  }

  /** 合并同一帧内的多次重绘请求（拖动窗口大小时会连续触发） */
  let paintRaf = 0;
  function schedulePaintWave() {
    if (paintRaf) return;
    paintRaf = window.requestAnimationFrame(() => {
      paintRaf = 0;
      paintWave();
    });
  }

  // ===================== 时间条与选区 =====================

  function setupTrimBar() {
    bar = window.YRTrimBar.create(ui.trimBar, {
      minSpan: MIN_SPAN,
      onRangeChange: (range) => onRangeChange(range),
      onSeek: (t, committing) => (committing ? seekTo(t, true) : previewSeek(t)),
    });
    paintWave();
  }

  function syncRangeUI() {
    if (!bar) return;
    const r = bar.getRange();
    ui.rangeLabel.textContent = fmtTime(r.start) + ' – ' + fmtTime(r.end);
    ui.clipDur.textContent = fmtTime(Math.max(0, r.end - r.start)) + ' / ' + fmtTime(S.duration);
    // 面板收起时不必刷新（峰值统计要走一遍包络，拖动中只做必要的工作）
    if (ui.gainPanel && !ui.gainPanel.hidden) updateGainHint();
    updateTarget();
  }

  function rangeIsTrimmed() {
    if (!bar || !(S.duration > 0)) return false;
    const { start, end } = bar.getRange();
    return start > 0.05 || end < S.duration - 0.05;
  }

  function onRangeChange(range) {
    syncRangeUI();
    if (!range) return;
    if (!range.committing) return; // 拖动过程中的预览交给 onSeek，这里只刷新区间文字
    // 松手后播放头贴到刚拖动的那根黄线，避免白线留在旧位置
    seekTo(range.source === 'end' ? range.end : range.start, true);
    if (rangeIsTrimmed()) {
      setStatus(S.saved ? '已调整裁剪区间，保存将再次更新同一个文件。' : '');
    }
  }

  // ===================== 播放控制 =====================

  let previewRaf = 0;
  let previewTime = 0;

  /**
   * 设置播放位置。元数据尚未就绪（readyState === 0）时浏览器会忽略 seek，
   * 此时直接跳过，避免抛错或把播放位置悄悄重置成 0。
   */
  function setAudioTime(time) {
    const a = ui.audio;
    if (!a || a.readyState === 0) return;
    try {
      a.currentTime = Math.max(0, Number(time) || 0);
    } catch (err) {
      dlog('定位播放位置失败：', err);
    }
  }

  function previewSeek(time) {
    const t = Number(time);
    previewTime = isFinite(t) ? t : 0;
    if (previewRaf) return;
    previewRaf = window.requestAnimationFrame(() => {
      previewRaf = 0;
      seekTo(previewTime, false);
    });
  }

  function seekTo(time, committing) {
    if (!S.ready || S.encoding) return;
    if (committing && previewRaf) {
      window.cancelAnimationFrame(previewRaf);
      previewRaf = 0;
    }
    const a = ui.audio;
    if (!a.paused) a.pause();
    const t = clamp(Number(time) || 0, 0, Math.max(0, S.duration - 0.001));
    setAudioTime(t);
    ui.curTime.textContent = fmtTime(t);
    if (bar) bar.setPlayhead(t);
  }

  function updatePlayIcon(playing) {
    ui.playBtn.classList.toggle('is-playing', !!playing);
  }

  function togglePlay() {
    if (!S.ready || S.encoding) return;
    const a = ui.audio;
    if (!a.paused) {
      a.pause();
      return;
    }
    const { start, end } = bar.getRange();
    if (!(end - start > MIN_SPAN)) return;
    if (a.currentTime < start || a.currentTime >= end - 0.02) setAudioTime(start);
    // 走过 Web Audio 试听链时必须先唤醒上下文（Chrome 默认 suspended → 无声）
    resumePreviewCtx();
    a.play().catch((err) => {
      setStatus('无法试听这段音频（' + errText(err) + '），但仍然可以裁剪并保存。', 'err');
    });
  }

  function onTimeUpdate() {
    const a = ui.audio;
    const t = Number(a.currentTime) || 0;
    ui.curTime.textContent = fmtTime(t);
    if (bar) bar.setPlayhead(t);
  }

  /** 常驻边界监视：播放到选区末端即停（每 80 ms 校验一次，开销可忽略） */
  function startWatchTimer() {
    if (S.watchTimer) return;
    S.watchTimer = window.setInterval(() => {
      const a = ui.audio;
      if (!S.ready || S.encoding || !a || a.paused || !bar) return;
      const { end } = bar.getRange();
      if (end > 0 && a.currentTime >= end - 0.03) {
        a.pause();
        setAudioTime(Math.min(end, Math.max(0, S.duration - 0.001)));
        if (bar) bar.setPlayhead(end);
        ui.curTime.textContent = fmtTime(end);
      }
    }, WATCH_MS);
  }

  // ===================== 目标文件名 / 保存方式 =====================

  /** 本次做了哪些处理（用于另存时的文件名后缀，避免"只调了音量"却叫 -trim） */
  function operationTags() {
    const tags = [];
    if (rangeIsTrimmed()) tags.push('trim');
    if (S.gainPercent > 0) tags.push('boost');
    return tags;
  }

  /** 本次保存的目标文件名（不含路径） */
  function targetName(ext) {
    const sameExt = ext === extOf(S.filename);
    if (S.overwrite && sameExt) return S.filename || 'audio.' + ext;
    if (S.overwrite) return stemOf(S.filename) + '.' + ext;
    const tags = operationTags();
    return stemOf(S.filename) + '-' + (tags.length ? tags.join('-') : 'trim') + '.' + ext;
  }

  /** 是否覆盖原文件（同格式 + 来自录制暂存） */
  function isOverwrite(ext) {
    return !!S.overwrite && ext === extOf(S.filename);
  }

  function updateTarget() {
    if (!S.ready) {
      ui.target.textContent = '—';
      ui.target.classList.remove('is-overwrite');
      return;
    }
    const ext = S.format;
    const name = targetName(ext);
    const overwrite = isOverwrite(ext);
    // 未裁剪也未增强 + MP3：保存等于把整段重新编码一次（纯粹白损一次），如实标出来；
    // 做了增强时重编码是用户要的效果，不再重复提醒。
    const lossy = ext === 'mp3' && !rangeIsTrimmed() && !(S.gainPercent > 0);
    const boost = S.gainPercent > 0 ? '（音量 +' + S.gainPercent + '%）' : '';
    ui.target.textContent =
      (overwrite ? '覆盖原文件：' : '保存为：') + name + boost + (lossy ? '（整段重编码）' : '');
    ui.target.title =
      (overwrite
        ? '保存后替换下载目录里的同名文件：' + name
        : '另存为新文件（不改动原文件）：' + name) +
      (lossy ? '\n当前区间未被裁剪，保存会把整段 MP3 重新编码一次（轻微损耗）。' : '');
    ui.target.classList.toggle('is-overwrite', overwrite);
  }

  // ===================== 自动裁剪静音 =====================

  function loadLevelPref() {
    if (!ui.silenceLevel) return;
    // 选项来自分析模块的档位表（单一数据源）
    const presets = window.YRAudioAnalysis.PRESETS;
    ui.silenceLevel.innerHTML = '';
    for (const p of presets) {
      const opt = document.createElement('option');
      opt.value = String(p.value);
      opt.textContent = p.label;
      ui.silenceLevel.appendChild(opt);
    }
    ui.silenceLevel.value = String(window.YRAudioAnalysis.DEFAULT_THRESHOLD_DB);
    try {
      chrome.storage.sync.get(LEVEL_KEY, (data) => {
        if (chrome.runtime.lastError) return;
        const saved = data && data[LEVEL_KEY];
        if (saved === undefined || saved === null) return;
        const value = String(saved);
        if (presets.some((p) => String(p.value) === value)) ui.silenceLevel.value = value;
      });
    } catch (err) {
      /* 偏好不可用：用默认档 */
    }
  }

  function currentThresholdDb() {
    const value = Number(ui.silenceLevel && ui.silenceLevel.value);
    return isFinite(value) ? value : window.YRAudioAnalysis.DEFAULT_THRESHOLD_DB;
  }

  async function autoTrim() {
    if (!S.ready || S.encoding || !bar) return;
    if (!S.analysis) {
      setStatus('波形数据不可用，无法自动检测静音。请手动拖动把手。', 'err');
      return;
    }
    ui.autoBtn.disabled = true;
    setStatus('正在检测首尾静音…');
    await sleep(0); // 让"检测中"先渲染出来（分析是同步计算，长音频会占一小会儿主线程）
    let res = null;
    try {
      res = window.YRAudioAnalysis.detectSilence(S.analysis, {
        thresholdDb: currentThresholdDb(),
        padSec: SILENCE_PAD_SEC,
      });
    } catch (err) {
      ui.autoBtn.disabled = false;
      setStatus('静音检测失败：' + errText(err), 'err');
      return;
    }
    ui.autoBtn.disabled = false;

    if (!res || res.allSilent) {
      setStatus('整段音频都没有检测到可听声音（当前灵敏度下），未做改动。', 'err');
      return;
    }
    if (res.start <= 0.02 && res.end >= S.duration - 0.02) {
      setStatus('首尾没有检测到静音（当前灵敏度下），未做改动。');
      return;
    }

    const before = bar.getRange();
    // 只在第一次自动裁剪时记录"原区间"：换灵敏度再算一次时，撤销仍回到手动设置的区间
    if (!S.undoRange) S.undoRange = { start: before.start, end: before.end };
    bar.setRange(res.start, res.end);
    syncRangeUI();
    seekTo(res.start, true);

    const head = res.start;
    const tail = Math.max(0, S.duration - res.end);
    const parts = [];
    if (head >= 0.05) parts.push('开头 ' + fmtTime(head));
    if (tail >= 0.05) parts.push('结尾 ' + fmtTime(tail));
    setStatus('已自动裁掉 ' + parts.join('、') + ' 的静音。', 'ok');
    ui.undoBtn.hidden = false;
    ui.undoBtn.disabled = false;
  }

  function undoAutoTrim() {
    if (!bar || !S.undoRange) return;
    bar.setRange(S.undoRange.start, S.undoRange.end);
    S.undoRange = null;
    ui.undoBtn.hidden = true;
    syncRangeUI();
    seekTo(0, true);
    setStatus('已恢复自动裁剪前的保留区间。');
  }

  // ===================== 音量增强 =====================

  /**
   * 建立「试听增强」链路（只在第一次需要增强时建立，回到 0% 后也不拆除 ——
   * MediaElementSource 一旦创建就无法还原，保留链路反而更稳定）。
   * 任何一步失败都退回到原音量试听，绝不让"调音量"影响"能不能听"。
   * @returns {object|null} { ctx, gainNode, shaper }
   */
  function ensurePreviewChain() {
    if (S.preview) return S.preview;
    const Ctor = window.AudioContext || window['webkitAudioContext'];
    if (!Ctor || !ui.audio) return null;
    try {
      if (!S.decodeCtx || S.decodeCtx.state === 'closed') S.decodeCtx = new Ctor();
      const ctx = S.decodeCtx;
      const source = ctx.createMediaElementSource(ui.audio);
      const gainNode = ctx.createGain();
      const shaper = ctx.createWaveShaper();
      // 4x 过采样让软膝的高次谐波不产生混叠（听感更干净，没有"沙沙"的杂音）
      shaper.oversample = '4x';
      gainNode.gain.value = 1;
      source.connect(gainNode);
      gainNode.connect(shaper);
      shaper.connect(ctx.destination);
      S.preview = { ctx, gainNode, shaper };
      dlog('试听增强链路已建立');
    } catch (err) {
      S.preview = null;
      dlog('试听增强不可用，按原音量试听：' + errText(err));
    }
    return S.preview;
  }

  /** 把当前百分比应用到试听链路（0% = 直通，不建立链路） */
  function applyPreviewGain() {
    const percent = S.gainPercent;
    if (!(percent > 0)) {
      if (!S.preview) return; // 从未增强过：原播放通路，一个节点都不加
    } else if (!ensurePreviewChain()) {
      return; // 链路建不起来：仍然可以增强并保存，只是听不到效果
    }
    const chain = S.preview;
    if (!chain) return;
    try {
      chain.gainNode.gain.value = percent > 0 ? window.YRAudioGain.percentToGain(percent) : 1;
      if (percent > 0) {
        // 曲线与百分比无关（增益由 GainNode 提供），生成一次后长期复用
        if (!S.gainCurve) S.gainCurve = window.YRAudioGain.buildCurve();
        chain.shaper.curve = S.gainCurve;
      } else {
        chain.shaper.curve = null; // 直通
      }
    } catch (err) {
      dlog('更新试听增益失败：' + errText(err));
    }
    // 正在播放时拖动滑块：链路可能是刚建立的（上下文还是 suspended），
    // 此时拖动本身就是用户手势，顺手唤醒一下，避免"一拖就静音"。
    if (percent > 0 && !ui.audio.paused) resumePreviewCtx();
  }

  /** 播放前唤醒 AudioContext（Chrome 要求用户手势后才能出声） */
  function resumePreviewCtx() {
    const chain = S.preview;
    if (!chain || chain.ctx.state !== 'suspended') return;
    const ret = chain.ctx.resume();
    if (ret && typeof ret.catch === 'function') ret.catch(() => {});
  }

  /**
   * 选区峰值（0..1）。峰值只与区间有关、与百分比无关，因此按区间缓存一次：
   * 拖动滑块时会连续触发刷新，没必要每次都把包络走一遍。
   */
  function selectionPeak() {
    if (!bar || !window.YRAudioGain) return 0;
    const { start, end } = bar.getRange();
    const cache = S.peakCache;
    if (cache && cache.start === start && cache.end === end) return cache.peak;
    const peak = window.YRAudioGain.peakInRange(S.analysis, start, end);
    S.peakCache = { start, end, peak };
    return peak;
  }

  /** 刷新"这次增强会不会压限幅"的提示（数据来自波形包络，不重扫 PCM） */
  function updateGainHint() {
    if (!ui.gainHint) return;
    // 面板收起时不必计算（展开时会再刷一次）
    if (ui.gainPanel && ui.gainPanel.hidden) return;
    if (!S.ready || !bar) {
      ui.gainHint.textContent = '载入音频后即可调节';
      return;
    }
    const percent = S.gainPercent;
    if (!(percent > 0)) {
      ui.gainHint.textContent = '原始音量，不做处理（保存也不会改变音量）';
      return;
    }
    const peak = selectionPeak();
    if (!(peak > 0)) {
      ui.gainHint.textContent = '试听即可听到增强效果，保存按当前百分比写入';
      return;
    }
    const info = window.YRAudioGain.plan(peak, percent);
    const before = Math.round(info.peakBefore * 100);
    const after = Math.round(info.peakAfter * 100);
    ui.gainHint.textContent = info.limited
      ? '峰值 ' + before + '% → ' + after + '%：已接近满幅，超出部分会被柔性压住（不会破音）'
      : '峰值 ' + before + '% → ' + after + '%：仍有余量，纯线性提升、不产生失真';
  }

  /** 高亮与当前百分比一致的快捷档位 */
  function syncGainPresets() {
    if (!ui.gainPresets) return;
    const chips = ui.gainPresets.querySelectorAll('.at-chip');
    for (let i = 0; i < chips.length; i++) {
      const pct = Number(chips[i].getAttribute('data-pct'));
      chips[i].classList.toggle('is-active', pct === S.gainPercent);
    }
  }

  /**
   * 设置增强百分比（滑块、快捷档位、保存后归零都走这里，保证 UI 与状态同步）。
   * @param {number} percent
   * @param {object} [opts] { quiet: 不刷新状态栏 }
   */
  function setGainPercent(percent, opts) {
    if (!window.YRAudioGain) return;
    const pct = window.YRAudioGain.clampPercent(percent);
    S.gainPercent = pct;
    if (ui.gainSlider) {
      ui.gainSlider.value = String(pct);
      ui.gainSlider.setAttribute(
        'aria-valuetext',
        pct > 0 ? '增强 ' + pct + '%，约 ' + window.YRAudioGain.dbText(pct) : '原始音量'
      );
    }
    if (ui.gainValue) ui.gainValue.textContent = pct > 0 ? '+' + pct + '%' : '关';
    if (ui.gainDb) ui.gainDb.textContent = window.YRAudioGain.dbText(pct);
    if (ui.gainBtn) {
      ui.gainBtn.textContent = pct > 0 ? '音量增强 +' + pct + '%' : '音量增强';
      ui.gainBtn.classList.toggle('is-on', pct > 0);
      ui.gainBtn.title =
        pct > 0
          ? '当前增强 +' + pct + '%（约 ' + window.YRAudioGain.dbText(pct) + '）；点击可继续调节或归零'
          : '按百分比提升音量（最高 +133%），保存时写入文件；试听会实时生效';
    }
    syncGainPresets();
    updateGainHint();
    updateTarget();
    applyPreviewGain();
    if (!opts || !opts.quiet) {
      if (S.ready && pct > 0) setStatus('已增强音量 +' + pct + '%（试听即时生效，保存后写入文件）。');
      else if (S.ready) setStatus('已恢复原始音量。');
    }
  }

  function toggleGainPanel(open) {
    if (!ui.gainPanel) return;
    const next = typeof open === 'boolean' ? open : ui.gainPanel.hidden;
    const hadFocus = ui.gainPanel.contains(document.activeElement);
    ui.gainPanel.hidden = !next;
    if (ui.gainBtn) ui.gainBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (next) {
      updateGainHint();
      // 聚焦滑块：此后 ← / → 调的是音量而不是播放位置（符合"焦点在谁身上就操作谁"）
      try {
        ui.gainSlider.focus({ preventScroll: true });
      } catch (err) {
        /* 旧浏览器忽略 preventScroll 选项 */
      }
    } else if (hadFocus) {
      // 焦点原本在面板里：连同焦点一起收回按钮，否则空格 / 方向键会落在隐藏控件上
      try {
        ui.gainBtn.focus({ preventScroll: true });
      } catch (err) {
        /* ignore */
      }
    }
  }

  /** 快捷档位（数据来自 audio-gain.js 的 PRESETS，界面不另写一份阈值） */
  function buildGainPresets() {
    if (!ui.gainPresets || !window.YRAudioGain) return;
    ui.gainPresets.innerHTML = '';
    for (const pct of window.YRAudioGain.PRESETS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'at-chip';
      btn.setAttribute('data-pct', String(pct));
      btn.textContent = pct > 0 ? '+' + pct + '%' : '原声';
      btn.title = pct > 0 ? '增强 ' + pct + '%（约 ' + window.YRAudioGain.dbText(pct) + '）' : '恢复原始音量';
      ui.gainPresets.appendChild(btn);
    }
    syncGainPresets();
  }

  /** 初始化增强控件：区间 / 步长 / 快捷档位全部取自 audio-gain.js（单一数据源） */
  function initGainUI() {
    if (!window.YRAudioGain) return;
    const g = window.YRAudioGain;
    if (ui.gainSlider) {
      ui.gainSlider.min = String(g.MIN_PERCENT);
      ui.gainSlider.max = String(g.MAX_PERCENT);
      ui.gainSlider.step = String(g.STEP);
    }
    buildGainPresets();
    setGainPercent(g.DEFAULT_PERCENT, { quiet: true });
  }

  // ===================== 编码进度 =====================

  function setProgress(ratio, text) {
    const pct = Math.round(clamp(ratio || 0, 0, 1) * 100);
    ui.progressBar.style.width = pct + '%';
    ui.progressMeta.textContent = (text || '正在编码…') + '（' + pct + '%）';
  }

  function refreshControls() {
    const busy = S.encoding;
    ui.saveBtn.disabled = !S.ready || busy;
    ui.playBtn.disabled = !S.ready || busy;
    ui.autoBtn.disabled = !S.ready || busy;
    ui.undoBtn.disabled = busy || ui.undoBtn.hidden;
    if (ui.silenceLevel) ui.silenceLevel.disabled = busy;
    // 「音量增强」：未载入音频 / 正在编码时不可调；面板本身保留展开状态，
    // 用户编码完可以直接继续调（按钮禁用即可，收起面板反而让人以为设置丢了）
    if (ui.gainBtn) ui.gainBtn.disabled = !S.ready || busy;
    if (ui.gainSlider) ui.gainSlider.disabled = !S.ready || busy;
    if (ui.gainPresets) {
      const chips = ui.gainPresets.querySelectorAll('.at-chip');
      for (let i = 0; i < chips.length; i++) chips[i].disabled = !S.ready || busy;
    }
    ui.cancelEncodeBtn.disabled = !busy;
    ui.trimBar.classList.toggle('is-busy', !!busy);
  }

  // ===================== 保存（编码 + 覆盖原文件） =====================

  /**
   * 触发一次下载并等待完成 / 中断。
   * @returns {Promise<{ok:boolean, filename:string}>} filename 为 Chrome 实际使用的文件名
   */
  function downloadFile(blob, filename, conflictAction) {
    return new Promise((resolve) => {
      let url = '';
      try {
        url = URL.createObjectURL(blob);
      } catch (err) {
        resolve({ ok: false, filename });
        return;
      }
      let downloadId = null;
      let settled = false;

      const settle = (ok) => {
        if (settled) return;
        settled = true;
        try {
          URL.revokeObjectURL(url);
        } catch (err) {
          /* ignore */
        }
        if (!ok || downloadId === null) {
          resolve({ ok, filename });
          return;
        }
        // 下载完成后再查一次：拿到 Chrome 实际落盘的文件名（可能被 uniquify 改名）
        try {
          chrome.downloads.search({ id: downloadId }, (items) => {
            const item = items && items[0];
            const actual = item && item.filename ? baseName(item.filename) : '';
            resolve({ ok: true, filename: actual || filename });
          });
        } catch (err) {
          resolve({ ok: true, filename });
        }
      };

      try {
        chrome.downloads.download({ url, filename, conflictAction }, (id) => {
          if (chrome.runtime.lastError || typeof id !== 'number') {
            settle(false);
            return;
          }
          downloadId = id;
          const onChanged = (delta) => {
            if (!delta || delta.id !== id) return;
            const state = delta.state && delta.state.current;
            if (state === 'complete' || state === 'interrupted') {
              chrome.downloads.onChanged.removeListener(onChanged);
              settle(state === 'complete');
            }
          };
          chrome.downloads.onChanged.addListener(onChanged);
        });
      } catch (err) {
        settle(false);
      }

      // 极端情况下完成事件丢失：主动查询一次，别让 Promise 悬挂
      window.setTimeout(() => {
        if (settled || downloadId === null) return;
        try {
          chrome.downloads.search({ id: downloadId }, (items) => {
            const item = items && items[0];
            if (item && item.state === 'complete') settle(true);
            else if (item && item.state === 'interrupted') settle(false);
          });
        } catch (err) {
          /* ignore */
        }
      }, 15000);
    });
  }

  /** 把刚保存的结果同步回暂存区：下次打开本页看到的就是磁盘上的同一份内容 */
  function stageSaved(blob, meta) {
    if (!window.YRPendingAudio) return;
    window.YRPendingAudio.save(blob, meta).then((ok) => {
      dlog('裁剪结果已更新暂存（ok=' + ok + '）');
    }).catch(() => {});
  }

  async function runSave() {
    if (!S.ready || S.encoding || !bar || !S.buffer) return;
    const { start, end } = bar.getRange();
    if (!(end - start > MIN_SPAN)) {
      setStatus('保留区间太短，请至少保留一段完整的声音。', 'err');
      return;
    }

    const ext = S.format;
    const filename = targetName(ext);
    const conflictAction = isOverwrite(ext) ? 'overwrite' : 'uniquify';

    if (!window.YRAudioEncode) {
      setStatus('编码模块未加载，请重新加载扩展后重试。', 'err');
      return;
    }

    // 音量增强：0% 时不传钩子（编码器原样投递，位精确）；否则交给 audio-gain
    // 生成逐块处理器，由编码器在投递每一块之前就地应用（不复制整段 PCM）。
    const gainPercent = S.gainPercent;
    let transform = null;
    if (gainPercent > 0 && window.YRAudioGain) {
      transform = window.YRAudioGain.createProcessor(gainPercent);
    }

    S.encoding = true;
    ui.progress.hidden = false;
    setProgress(0, '正在编码 ' + ext.toUpperCase() + '…');
    setStatus('');
    refreshControls();
    if (!ui.audio.paused) ui.audio.pause();

    try {
      const out = await window.YRAudioEncode.encode(S.buffer, {
        start,
        end,
        format: ext,
        transform,
        onProgress: (ratio) => setProgress(ratio, '正在编码 ' + ext.toUpperCase() + '…'),
      });

      setProgress(1, '正在写入文件…');
      const saved = await downloadFile(out.blob, filename, conflictAction);
      if (!saved.ok) throw new Error('浏览器未能写入文件，请检查下载设置后重试');

      S.saved = true;
      // 保存后的文件名即后续保存的基准：再次保存会更新同一个文件，不会堆出一串副本
      const savedName = saved.filename || filename;
      S.filename = savedName;
      S.mime = out.mime;
      S.overwrite = true;
      ui.fileName.textContent = savedName;
      ui.fileName.title = savedName;
      ui.headHint.textContent = '裁剪后会替换 ' + savedName;

      stageSaved(out.blob, {
        filename: savedName,
        mime: out.mime,
        format: ext,
        ext,
        durationMs: Math.round((end - start) * 1000),
        overwrite: true,
      });

      setStatus(
        (conflictAction === 'overwrite' ? '已保存并替换原文件：' : '已保存：') +
          savedName +
          (gainPercent > 0 ? '（音量 +' + gainPercent + '% 已写入）' : ''),
        'ok'
      );
      // 保存后保留滑块数值，不归零：本页的模型始终是「原始 PCM + 选区 + 增强百分比」，
      // 而 S.buffer 一直是未处理的原始 PCM，所以同参数再保存一次结果完全一致（幂等），
      // 不存在"叠加两次"的可能。反过来，若这里把滑块归零，用户随后一次保存就会把
      // 文件里的增强抹掉 —— 那才是真正会伤到用户的坑。
      ui.closeBtn.textContent = '完成';
      updateTarget();
      refreshControls();
    } catch (err) {
      const msg = errText(err);
      const cancelled = msg.indexOf('已取消') >= 0;
      setStatus((cancelled ? '已取消保存：' : '保存失败：') + msg, cancelled ? '' : 'err');
    } finally {
      S.encoding = false;
      ui.progress.hidden = true;
      refreshControls();
    }
  }

  // ===================== 载入音频 =====================

  /** 复用同一个 AudioContext 解码（返回值是独立于上下文的 AudioBuffer 数据） */
  function decodeAudio(arrayBuffer) {
    return new Promise((resolve, reject) => {
      const Ctor = window.AudioContext || window['webkitAudioContext'];
      if (!Ctor) {
        reject(new Error('当前环境不支持音频解码'));
        return;
      }
      try {
        if (!S.decodeCtx || S.decodeCtx.state === 'closed') S.decodeCtx = new Ctor();
      } catch (err) {
        reject(err);
        return;
      }
      // 兼容两种调用风格：返回 Promise 与回调（只在其中一种上收口，避免重复 resolve）
      try {
        const ret = S.decodeCtx.decodeAudioData(
          arrayBuffer,
          (buffer) => resolve(buffer),
          (err) => reject(err || new Error('音频解码失败'))
        );
        if (ret && typeof ret.then === 'function') ret.then(resolve).catch(reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function releaseSession() {
    if (S.objectUrl) {
      try {
        URL.revokeObjectURL(S.objectUrl);
      } catch (err) {
        /* ignore */
      }
    }
    S.objectUrl = '';
    S.buffer = null;
    S.analysis = null;
    S.ready = false;
    S.saved = false;
    S.undoRange = null;
    S.peakCache = null;
    ui.undoBtn.hidden = true;
    // 换文件 / 重新载入时增强归零：新一段音频不该继承上一段的音量设置
    if (window.YRAudioGain) setGainPercent(0, { quiet: true });
    try {
      ui.audio.pause();
      ui.audio.removeAttribute('src');
      ui.audio.load();
    } catch (err) {
      /* ignore */
    }
  }

  /**
   * 展示空态：没有可裁剪的音频（未暂存 / 已处理 / 解析失败）时，把界面文案
   * 全部切回"等你选文件"，避免残留上一条音频的头信息与「替换原文件」字样。
   * @param {string} message 状态栏提示
   * @param {'ok'|'err'} [kind]
   */
  function showEmptyState(message, kind) {
    hideLoading();
    ui.empty.hidden = false;
    ui.fileName.textContent = '—';
    ui.fileName.title = '';
    ui.headHint.textContent = '录制网页声音并保存后，本页会自动打开';
    ui.saveBtn.textContent = '保存';
    ui.saveBtn.disabled = true;
    ui.target.textContent = '—';
    ui.target.classList.remove('is-overwrite');
    updatePlayIcon(false);
    setStatus(message || '', kind);
  }

  /**
   * 主装配：给定 blob 与元信息后，解码 → 画波形 → 建时间条 → 放开交互。
   * @param {Blob} blob 音频数据
   * @param {object} info { filename, mime, format, overwrite, source }
   */
  async function loadAndSetup(blob, info) {
    releaseSession();
    const meta = info || {};
    S.blob = blob;
    S.filename = meta.filename || 'audio.mp3';
    S.mime = meta.mime || blob.type || '';
    S.format = meta.format === 'wav' ? 'wav' : 'mp3';
    S.overwrite = meta.overwrite !== false;
    S.source = meta.source || 'local';
    S.duration = 0;

    ui.fileName.textContent = S.filename;
    ui.fileName.title = S.filename;
    ui.empty.hidden = true;
    ui.curTime.textContent = fmtTime(0);
    ui.totalTime.textContent = fmtTime(0);
    ui.rangeLabel.textContent = fmtTime(0) + ' – ' + fmtTime(0);
    ui.clipDur.textContent = fmtTime(0) + ' / ' + fmtTime(0);
    ui.target.textContent = '—';
    ui.target.classList.remove('is-overwrite');
    ui.headHint.textContent = S.overwrite
      ? '裁剪后会替换刚保存的 ' + S.format.toUpperCase() + ' 文件'
      : '另存为新文件，不会改动原文件';
    ui.saveBtn.textContent = S.overwrite ? '保存并替换原文件' : '保存裁剪结果';
    ui.saveBtn.disabled = true;
    ui.closeBtn.textContent = '取消';
    setStatus('');
    updatePlayIcon(false);
    refreshControls();

    // 试听用的播放器（解码另走 decodeAudioData，互不影响）
    S.objectUrl = URL.createObjectURL(blob);
    ui.audio.src = S.objectUrl;
    try {
      ui.audio.load();
    } catch (err) {
      /* ignore */
    }

    // 解码要把整段音频展开成 PCM（约 11 MB/分钟），大文件会有明显等待
    const big = blob.size > 120 * 1024 * 1024;
    setLoading(big ? '音频较大，正在解码（可能需要数十秒）…' : '正在解码音频…');
    let buffer = null;
    try {
      const raw = await blob.arrayBuffer();
      buffer = await decodeAudio(raw);
    } catch (err) {
      showEmptyState('无法解析这段音频：' + errText(err) + '。可换一个文件再试。', 'err');
      return;
    }

    if (!buffer || !(buffer.length > 0)) {
      showEmptyState('这段音频是空的，没有可裁剪的内容。', 'err');
      return;
    }

    S.buffer = buffer;
    S.duration = Number(buffer.duration) || buffer.length / (buffer.sampleRate || 48000);
    ui.totalTime.textContent = fmtTime(S.duration);

    setLoading('正在分析波形…');
    await sleep(0); // 让"分析中"先上屏（分析是同步的一次遍历）
    try {
      S.analysis = window.YRAudioAnalysis.analyze(buffer);
    } catch (err) {
      S.analysis = null;
      dlog('波形分析失败：' + errText(err));
    }

    // 先置为就绪：syncRangeUI / updateTarget 会据此显示"要保存成哪个文件名"
    S.ready = true;
    if (!bar) setupTrimBar();
    bar.setDuration(S.duration);
    bar.setPlayhead(0);
    syncRangeUI();
    paintWave();
    hideLoading();
    refreshControls();
    setStatus(
      S.overwrite
        ? '拖动黄色把手选择要保留的片段，或点击「自动裁剪静音」；保存后会替换刚写入的原文件。'
        : '拖动黄色把手选择要保留的片段，或点击「自动裁剪静音」；保存会另存为新文件。'
    );
    dlog(
      '已载入：' + S.filename + '（' + S.format + '，' + S.duration.toFixed(2) + ' 秒，覆盖=' + S.overwrite + '）'
    );
  }

  // ===================== 关闭页面 =====================

  /** 扩展标签页里 window.close() 常被拦截：再用 chrome.tabs 移除自身兜底 */
  function closeSelf() {
    try {
      window.close();
    } catch (err) {
      /* 走到兜底 */
    }
    window.setTimeout(() => {
      if (window.closed) return;
      try {
        chrome.tabs.getCurrent((tab) => {
          if (tab && typeof tab.id === 'number') chrome.tabs.remove(tab.id);
        });
      } catch (err) {
        /* ignore */
      }
    }, 150);
  }

  function closePage() {
    if (S.encoding) {
      setStatus('正在编码，请等待完成（或点「取消编码」）后再关闭。', 'err');
      return;
    }
    const dirty = rangeIsTrimmed() || S.gainPercent > 0;
    if (!S.saved && dirty) {
      if (
        !window.confirm(
          '裁剪 / 音量增强尚未保存。关闭页面将丢弃本次设置（原文件不变）。确定关闭吗？'
        )
      ) {
        return;
      }
    }
    if (S.decodeCtx && S.decodeCtx.state !== 'closed') {
      try {
        S.decodeCtx.close();
      } catch (err) {
        /* ignore */
      }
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

  // ===================== 事件 =====================

  /**
   * 是否是"会吃掉键盘输入"的控件。
   * 滑块（input[type=range]）不算：空格仍应播放 / 暂停，但左右键留给滑块自己调音量。
   */
  function isTypingTarget(node) {
    const tag = node && (node.tagName || '').toLowerCase();
    if (!tag) return !!(node && node.isContentEditable);
    if (tag === 'textarea' || tag === 'select') return true;
    if (node.isContentEditable) return true;
    if (tag !== 'input') return false;
    const type = String(node.type || 'text').toLowerCase();
    return type !== 'range' && type !== 'checkbox' && type !== 'radio' && type !== 'button';
  }

  /** 焦点在滑块上时，左右键属于"调音量"，不能再抢去定位播放头 */
  function isRangeTarget(node) {
    const tag = node && (node.tagName || '').toLowerCase();
    return tag === 'input' && String((node && node.type) || '').toLowerCase() === 'range';
  }

  /** 方向键步长：单击 1s / Shift 5s / 按住连发 0.25s */
  function stepForKey(ev) {
    if (ev.repeat) return 0.25;
    return ev.shiftKey ? 5 : 1;
  }

  function nudge(deltaSec) {
    if (!S.ready || S.encoding) return;
    const a = ui.audio;
    seekTo(clamp((Number(a.currentTime) || 0) + deltaSec, 0, Math.max(0, S.duration - 0.001)), true);
  }

  function onKeyDown(ev) {
    if (isTypingTarget(ev.target)) return;
    if (ev.code === 'Space') {
      ev.preventDefault();
      if (!ev.repeat) togglePlay(); // 长按不连续翻转
    } else if (ev.code === 'ArrowLeft') {
      if (isRangeTarget(ev.target)) return; // 焦点在滑块上：让滑块自己减音量
      ev.preventDefault();
      nudge(-stepForKey(ev));
    } else if (ev.code === 'ArrowRight') {
      if (isRangeTarget(ev.target)) return;
      ev.preventDefault();
      nudge(stepForKey(ev));
    }
  }

  function wireEvents() {
    ui.playBtn.addEventListener('click', togglePlay);
    ui.saveBtn.addEventListener('click', runSave);
    ui.closeBtn.addEventListener('click', closePage);
    ui.autoBtn.addEventListener('click', autoTrim);
    ui.undoBtn.addEventListener('click', undoAutoTrim);
    ui.cancelEncodeBtn.addEventListener('click', () => {
      if (!S.encoding) return;
      if (window.YRAudioEncode) window.YRAudioEncode.cancel();
      setProgress(0, '正在取消…');
    });

    if (ui.silenceLevel) {
      ui.silenceLevel.addEventListener('change', () => {
        const value = String(currentThresholdDb());
        try {
          chrome.storage.sync.set({ [LEVEL_KEY]: Number(value) });
        } catch (err) {
          /* 存储不可用：本次选择仍然生效 */
        }
        // 已经自动裁剪过：按新灵敏度重算一次，符合"改档位就能看到效果"的直觉
        if (S.ready && S.undoRange) autoTrim();
      });
    }

    // ---- 音量增强：按钮展开面板，滑块 / 快捷档位调百分比 ----
    if (ui.gainBtn) {
      ui.gainBtn.addEventListener('click', () => toggleGainPanel());
    }
    if (ui.gainSlider) {
      // input 覆盖拖动过程（试听实时变化），change 覆盖键盘单击与松手
      ui.gainSlider.addEventListener('input', () => setGainPercent(ui.gainSlider.value, { quiet: true }));
      ui.gainSlider.addEventListener('change', () => setGainPercent(ui.gainSlider.value));
      // 双击滑块回到原声：一个常见的小手势，省得拖回去
      ui.gainSlider.addEventListener('dblclick', () => setGainPercent(0));
    }
    if (ui.gainPresets) {
      ui.gainPresets.addEventListener('click', (ev) => {
        const chip = ev.target && ev.target.closest ? ev.target.closest('.at-chip') : null;
        if (!chip || chip.disabled) return;
        setGainPercent(chip.getAttribute('data-pct'));
      });
    }

    ui.audio.addEventListener('timeupdate', onTimeUpdate);
    ui.audio.addEventListener('play', () => updatePlayIcon(true));
    ui.audio.addEventListener('pause', () => updatePlayIcon(false));
    ui.audio.addEventListener('ended', () => {
      updatePlayIcon(false);
      if (bar) bar.setPlayhead(bar.getRange().end);
    });
    ui.audio.addEventListener('error', () => {
      if (!S.ready) return; // 解码失败时已单独提示
      setStatus('这段音频无法试听（浏览器不支持该编码），但仍可以裁剪并保存。', '');
    });

    window.addEventListener('keydown', onKeyDown);
    // 松开空格也要拦截，避免浏览器把空格当成"激活聚焦按钮"，导致播放状态被二次翻转
    window.addEventListener('keyup', (ev) => {
      if (ev.code === 'Space' && !isTypingTarget(ev.target)) ev.preventDefault();
    });
    window.addEventListener('beforeunload', (ev) => {
      if (!S.encoding) return;
      ev.preventDefault();
      ev.returnValue = '';
    });

    // 兜底入口：没有暂存音频时允许自选本地文件
    ui.pickBtn.addEventListener('click', () => ui.picker.click());
    ui.picker.addEventListener('change', () => {
      const file = ui.picker.files && ui.picker.files[0];
      if (!file) return;
      ui.picker.value = '';
      loadAndSetup(file, {
        filename: file.name || 'audio.mp3',
        mime: file.type || '',
        format: formatOfName(file.name, file.type),
        // 本地文件不在下载目录里，绝不覆盖它 → 另存为新文件
        overwrite: false,
        source: 'local',
      });
    });

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => schedulePaintWave());
      ro.observe(ui.trimBar);
    } else {
      window.addEventListener('resize', schedulePaintWave);
    }
  }

  // ===================== 启动 =====================

  async function boot() {
    wireEvents();
    loadLevelPref();
    initGainUI();
    refreshControls();
    startWatchTimer();

    let pending = null;
    try {
      pending = window.YRPendingAudio ? await window.YRPendingAudio.load() : null;
    } catch (err) {
      pending = null;
    }

    if (pending && pending.blob) {
      const meta = pending.meta || {};
      let blob = pending.blob;
      // OPFS 取回的 File 常常丢失 MIME，用元信息补回来（Blob 类型影响后续解码提示）
      if (!blob.type && meta.mime) {
        blob = new Blob([blob], { type: meta.mime });
      }
      const filename = meta.filename || 'audio.mp3';
      dlog('载入待裁剪音频：' + filename);
      await loadAndSetup(blob, {
        filename,
        mime: meta.mime || blob.type || '',
        format: meta.format === 'wav' ? 'wav' : formatOfName(filename, meta.mime || blob.type),
        overwrite: meta.overwrite !== false,
        source: meta.source || 'recording',
      });
      return;
    }

    // 空态文案已在卡片里讲清楚，状态栏不再重复一遍
    showEmptyState('');
  }

  boot();
})();
