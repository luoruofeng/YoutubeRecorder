/**
 * audio/popup-audio.js —— 弹窗里的「录制网页声音」面板
 *
 * 【职责】只做界面与交互，不碰捕获：开始 / 停止都转成消息交给 background
 * （audio/background-audio.js），状态一律以 background 回查与 AUD_STATE 广播为准。
 * 因此弹窗随时关了再开，都能看到真实的录制状态并继续停止。
 *
 * 【交互约定】
 * · 「录制网页声音」：当前标签页可捕获时可用；视频录制进行中自动禁用（互斥）。
 * · 「停止录制」：录制 / 准备阶段可用，点击后进入「组装音频 → 保存」的只读态。
 * · 输出格式在录制开始前可选（MP3 / WAV），选择记在 storage.sync，下次沿用。
 * · 录制中每 500 ms 刷新一次计时与音量条，用户能直观确认「确实在录到声音」。
 */
(() => {
  'use strict';

  /** 输出格式偏好键（与弹窗内联的选择框保持一致） */
  const FORMAT_KEY = 'yrAudioFormat';
  const DEFAULT_FORMAT = 'mp3';

  /** 待裁剪音频的元信息键（与 shared/pending-audio.js 的 META_KEY 保持一致） */
  const PENDING_KEY = 'yrPendingAudio';

  /** 面板元素（缺失说明 HTML 未更新，直接退出不影响视频录制） */
  const els = {
    dot: document.getElementById('yr-audio-dot'),
    timer: document.getElementById('yr-audio-timer'),
    format: document.getElementById('yr-audio-format'),
    level: document.getElementById('yr-audio-level'),
    start: document.getElementById('yr-audio-start'),
    stop: document.getElementById('yr-audio-stop'),
    reset: document.getElementById('yr-audio-reset'),
    edit: document.getElementById('yr-audio-edit'),
    tip: document.getElementById('yr-audio-tip'),
    error: document.getElementById('yr-audio-error'),
  };
  if (!els.start || !els.stop) return;

  /** 面板状态（与 background 的音频状态一致） */
  const state = {
    phase: 'idle', // idle | starting | recording | stopping | saving | error
    startedAt: 0,
    durationMs: 0,
    level: 0,
    format: DEFAULT_FORMAT,
    error: null,
    notice: '',
  };

  /** 当前标签页 id（开始录制时上报给 background） */
  let tabId = null;
  /** 当前标签页是否可捕获（浏览器内部页面 / 扩展页面无法捕获） */
  let capturable = false;
  /** 视频录制是否占用中（true 时禁用音频开始按钮，避免互相抢 tabCapture） */
  let videoBusy = false;
  /** 面板自身尚未拿到首次状态时的乐观标记 */
  let starting = false;
  /** 计时 / 音量刷新定时器 */
  let tickTimer = null;

  const BUSY_PHASES = ['starting', 'recording', 'stopping', 'saving'];

  function formatClock(ms) {
    const total = Math.max(0, Math.floor((ms || 0) / 1000));
    return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
  }

  function isBusy() {
    return BUSY_PHASES.indexOf(state.phase) >= 0;
  }

  /** 当前展示用的计时（录制中按 startedAt 实时算） */
  function elapsed() {
    if (state.phase === 'recording' && state.startedAt) return Date.now() - state.startedAt;
    return state.durationMs || 0;
  }

  /** 发消息给 background（无响应返回空对象，绝不抛错） */
  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (resp) => {
          if (chrome.runtime.lastError) resolve({});
          else resolve(resp || {});
        });
      } catch (err) {
        resolve({});
      }
    });
  }

  // ===================== 渲染 =====================

  function render() {
    const phase = state.phase || 'idle';
    const recording = phase === 'recording';
    const working = phase === 'starting' || phase === 'stopping' || phase === 'saving';

    // 指示点：录制中绿色呼吸，处理中橙色呼吸，错误红色
    let dotClass = 'yr-audio-dot';
    if (recording) dotClass += ' is-recording';
    else if (working) dotClass += ' is-busy';
    else if (phase === 'error') dotClass += ' is-error';
    if (els.dot) els.dot.className = dotClass;

    // 计时：录制中实时，其余展示上一次录制时长
    const ms = elapsed();
    if (els.timer) {
      els.timer.hidden = !ms;
      els.timer.textContent = formatClock(ms);
    }

    // 音量条：只有录制中才有电平，其余归零
    if (els.level) {
      const pct = recording ? Math.min(100, Math.round((state.level || 0) * 100)) : 0;
      els.level.style.width = pct + '%';
    }

    // 格式选择：只有空闲 / 出错时才可改
    if (els.format) {
      els.format.disabled = isBusy() || starting;
      els.format.value = state.format || els.format.value;
    }

    // 按钮态
    els.start.disabled = !capturable || isBusy() || videoBusy || starting;
    els.stop.disabled = !(recording || phase === 'starting');
    if (els.reset) els.reset.hidden = phase !== 'error';
    // 裁剪入口在录制 / 保存期间不可点（保存完成后由 refreshEditEntry 重新判定是否显示）
    if (els.edit) els.edit.disabled = isBusy() || starting;

    // 文案
    if (els.tip) {
      if (recording) {
        els.tip.textContent =
          '正在录制：请保持该标签页打开，页面声音会照常播放。结束后点击「停止录制」，文件会自动保存到下载目录。';
      } else if (phase === 'starting') {
        els.tip.textContent = '正在准备音频捕获…';
      } else if (phase === 'stopping') {
        els.tip.textContent = '正在组装音频数据…';
      } else if (phase === 'saving') {
        els.tip.textContent = '正在保存到本地…';
      } else if (!capturable) {
        els.tip.textContent =
          '当前页面无法捕获声音（浏览器内部页面、扩展页面与商店页面不支持）。请切换到普通网页后重试。';
      } else if (videoBusy) {
        els.tip.textContent = '视频录制进行中，结束后即可录制网页声音（同一标签页只能有一路捕获）。';
      } else if (phase === 'error') {
        els.tip.textContent = '上次录制未能完成，可修改格式或点击下方按钮重新录制。';
      } else {
        els.tip.textContent =
          '录制当前标签页发出的声音（无需播放视频）。输出 ' +
          (state.format === 'wav' ? 'WAV（未压缩，约 11 MB/分钟）' : 'MP3（192 kbps）') +
          '，结束后自动保存到下载目录。';
      }
    }

    // 错误 / 提示块
    if (!els.error) return;
    const err = phase === 'error' ? state.error : null;
    if (err) {
      els.error.hidden = false;
      els.error.className = 'yr-error';
      els.error.textContent = (err.title ? err.title + '\n' : '') + (err.message || '');
    } else if (state.notice && !isBusy()) {
      els.error.hidden = false;
      els.error.className = 'yr-error yr-notice';
      els.error.textContent = state.notice;
    } else {
      els.error.hidden = true;
    }
  }

  // ===================== 状态同步 =====================

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    if (next.phase) state.phase = next.phase;
    if (typeof next.startedAt === 'number') state.startedAt = next.startedAt;
    if (typeof next.durationMs === 'number') state.durationMs = next.durationMs;
    if (typeof next.level === 'number') state.level = next.level;
    if (next.format) state.format = next.format;
    if (next.error !== undefined) state.error = next.error;
    if (typeof next.notice === 'string') state.notice = next.notice;
  }

  async function refreshState() {
    const resp = await send({ type: 'YR_AUD_GET_STATE' });
    if (resp && resp.state) applyState(resp.state);
  }

  /**
   * 是否显示「裁剪最近保存的声音」入口。
   * 只读 storage.session 里的元信息（不读文件内容，开销可忽略）：保存成功后
   * 离屏会把刚保存的音频暂存下来并自动打开裁剪页；用户关掉那个标签页后，
   * 这里提供一个重新进入的入口。
   */
  function refreshEditEntry() {
    if (!els.edit) return;
    let query = null;
    try {
      query = chrome.storage.session.get(PENDING_KEY);
    } catch (err) {
      query = null;
    }
    if (!query || typeof query.then !== 'function') {
      els.edit.hidden = true;
      return;
    }
    query
      .then((data) => {
        const meta = data && data[PENDING_KEY];
        const has = !!(meta && meta.filename);
        els.edit.hidden = !has || isBusy();
        if (has) els.edit.title = '裁剪刚保存的音频：' + meta.filename;
      })
      .catch(() => {
        els.edit.hidden = true;
      });
  }

  /** 视频录制是否占用中（互斥门禁） */
  async function refreshVideoGate() {
    const resp = await send({ type: 'YR_GET_STATE' });
    const phase = resp && resp.state && resp.state.phase;
    videoBusy = !!phase && phase !== 'idle' && phase !== 'error';
  }

  /** 探测当前标签页与可捕获性 */
  async function detectTab() {
    const tabs = await new Promise((resolve) => {
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, resolve);
      } catch (err) {
        resolve([]);
      }
    });
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.id !== 'number') {
      tabId = null;
      capturable = false;
      return;
    }
    tabId = tab.id;
    const url = String(tab.url || '');
    // 拿不到 URL（权限受限）时按可捕获处理，交给浏览器在真正开始时给出错误
    capturable = !url || /^(https?|file):/i.test(url);
  }

  // ===================== 用户操作 =====================

  async function doStart() {
    if (!capturable || !tabId) return;
    starting = true;
    els.start.disabled = true;
    els.stop.disabled = true;
    state.error = null;
    state.notice = '';
    state.phase = 'starting';
    render();

    const resp = await send({ type: 'YR_AUD_START', tabId, format: state.format || DEFAULT_FORMAT });
    starting = false;

    if (resp && resp.ok) {
      await refreshState();
      render();
      return;
    }
    state.phase = 'error';
    state.error = {
      title: '无法开始录制',
      message: (resp && resp.message) || '启动请求失败，请稍后重试。',
    };
    render();
  }

  async function doStop() {
    els.stop.disabled = true;
    // 乐观进入收尾态：真正进度由 AUD_STATE 广播推进（不立刻回查，避免状态回跳）
    if (state.phase === 'recording') state.phase = 'stopping';
    render();
    const resp = await send({ type: 'YR_AUD_STOP' });
    if (resp && resp.ok === false) {
      // 会话已失效等异常：以后台真实状态为准
      await refreshState();
      render();
    }
  }

  async function doReset() {
    if (els.reset) els.reset.disabled = true;
    await send({ type: 'YR_AUD_RESET' });
    await new Promise((resolve) => window.setTimeout(resolve, 400));
    if (els.reset) els.reset.disabled = false;
    await refreshState();
    render();
  }

  els.start.addEventListener('click', doStart);
  els.stop.addEventListener('click', doStop);
  if (els.reset) els.reset.addEventListener('click', doReset);
  if (els.edit) {
    // 打开（或复用并刷新）「声音裁剪」标签页：数据由页面自己从 OPFS 读取
    els.edit.addEventListener('click', async () => {
      els.edit.disabled = true;
      await send({ type: 'YR_AUD_OPEN_TRIM' });
      window.setTimeout(() => {
        els.edit.disabled = false;
      }, 800);
    });
  }

  if (els.format) {
    els.format.addEventListener('change', () => {
      state.format = els.format.value === 'wav' ? 'wav' : 'mp3';
      try {
        chrome.storage.sync.set({ [FORMAT_KEY]: state.format });
      } catch (err) {
        /* 存储不可用：本次选择仍然生效 */
      }
      render();
    });
  }

  // ===================== 广播 =====================

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'AUD_STATE') {
      const wasBusy = isBusy();
      applyState(message);
      render();
      // 从「处理中」回到空闲：保存刚刚结束，重新判定是否出现裁剪入口
      if (wasBusy && !isBusy()) refreshEditEntry();
      return;
    }
    // 视频录制状态变化会影响音频按钮的可用性
    if (message.type === 'REC_STATE') {
      refreshVideoGate().then(render);
    }
  });

  // ===================== 初始化 =====================

  (async function init() {
    // 读取输出格式偏好
    try {
      chrome.storage.sync.get(FORMAT_KEY, (data) => {
        if (chrome.runtime.lastError) return;
        const saved = data && data[FORMAT_KEY];
        state.format = saved === 'wav' ? 'wav' : DEFAULT_FORMAT;
        if (els.format) els.format.value = state.format;
        render();
      });
    } catch (err) {
      /* 忽略：使用默认格式 */
    }

    await detectTab();
    await refreshVideoGate();
    await refreshState();
    render();
    refreshEditEntry();

    // 录制中每 500 ms 刷新计时与音量条；其它状态由广播驱动
    tickTimer = window.setInterval(() => {
      if (state.phase === 'recording') render();
    }, 500);
  })();

  window.addEventListener('unload', () => {
    if (tickTimer) window.clearInterval(tickTimer);
  });
})();
