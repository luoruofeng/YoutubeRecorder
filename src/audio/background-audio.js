/**
 * audio/background-audio.js —— 「录制网页声音」的 service worker 侧状态机
 *
 * 【为什么单独成文件】
 * 音频录制与视频录制是两条独立链路（互斥关系），把音频的状态机、启动握手、
 * 下载代理与通知全部收敛在这里，background.js 只保留「接线」（见文件末尾的
 * YRAudioBg.configure 调用与消息分发），主录制流程的可读性不受影响。
 * service worker 是传统脚本，因此用 importScripts 引入（MV3 不允许配置多个后台脚本）。
 *
 * 【职责】
 * 1. 承接弹窗的 YR_AUD_START / YR_AUD_STOP / YR_AUD_RESET / YR_AUD_GET_STATE；
 * 2. 在**用户手势链路内**申请 tabCapture 的 streamId（chrome.tabCapture
 *    .getMediaStreamId 只认可这一次同步调用，异步等待后再申请会丢失手势）；
 * 3. 确保离屏文档存在并把 AUD_START 转发过去（离屏脚本可能尚未就绪，带重发）；
 * 4. 维护全局音频状态（含 storage.session 持久化）、图标徽标与系统通知，
 *    供随时开关的弹窗回查；
 * 5. 代理 AUD_DOWNLOAD_FILE（离屏无法直接调用 chrome.downloads），并在下载
 *    完成 / 中断后回执给离屏（离屏据此回收 blob URL 并回到 idle）。
 *
 * 【互斥】同一标签页只能有一路 tabCapture 消费者：
 *   · 本文件启动前检查视频 phase（hooks.getVideoPhase）；
 *   · background.js 的 requestStart 启动视频前检查 isActive()。
 */

self.YRAudioBg = (() => {
  'use strict';

  /** 全局音频状态在 storage.session 中的键（SW 重启后水合） */
  const STATE_KEY = 'yrAudioState';

  /** 输出格式白名单 */
  const FORMATS = ['mp3', 'wav'];
  const DEFAULT_FORMAT = 'mp3';

  /** 启动握手：离屏刚创建时脚本可能还没注册监听，重发保证至少一次生效 */
  const START_ATTEMPTS = 8;
  const START_RETRY_MS = 400;
  const MESSAGE_TIMEOUT_MS = 2500;

  /** 是否为「活动会话」（占用 tabCapture、需要互斥） */
  const ACTIVE_PHASES = ['starting', 'recording', 'stopping', 'saving'];

  /** 音频录制状态（内存权威；变更后写入 storage.session） */
  const A = {
    phase: 'idle', // idle | starting | recording | stopping | saving | error
    startedAt: 0,
    durationMs: 0,
    level: 0,
    format: DEFAULT_FORMAT,
    error: null, // { title, message }
    notice: '',
    tabId: null,
    downloadName: '', // 本次请求下载时给出的文件名（用于回查真实落盘文件名）
  };

  /** background.js 注入的接线（避免把离屏生命周期 / 通知实现复制一份） */
  const hooks = {
    ensureOffscreen: () => Promise.resolve(), // 确保离屏文档存在
    releaseOffscreenSoon: () => {}, // 会话结束后延迟回收离屏（留复用窗口）
    getVideoPhase: () => 'idle', // 视频录制当前 phase（互斥判断）
    setBadge: () => {}, // 录制中徽标（false = 恢复视频相位对应的徽标）
    notifyStart: () => {}, // 「正在录制网页声音」常驻通知
    notifyStop: () => {}, // 清除常驻通知
    notifyResult: () => {}, // 保存成功 / 失败的一次性通知
  };

  /** SW 重启后的状态水合（只做一次） */
  let hydration = null;
  /** 持久化节流：录制中每 500 ms 会收到一次状态广播，没必要每次都写 storage */
  let lastPersistAt = 0;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normalizeFormat(value) {
    return FORMATS.indexOf(value) >= 0 ? value : DEFAULT_FORMAT;
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.round((ms || 0) / 1000));
    return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
  }

  // ===================== 状态维护 =====================

  function describe() {
    return {
      phase: A.phase,
      startedAt: A.startedAt,
      durationMs: A.durationMs,
      level: A.level,
      format: A.format,
      error: A.error,
      notice: A.notice,
      tabId: A.tabId,
    };
  }

  function persist(force) {
    if (!chrome.storage || !chrome.storage.session) return;
    const now = Date.now();
    if (!force && now - lastPersistAt < 1500) return;
    lastPersistAt = now;
    try {
      chrome.storage.session.set({ [STATE_KEY]: describe() }).catch(() => {});
    } catch (err) {
      /* storage 不可用：维持内存状态 */
    }
  }

  /** 广播给弹窗（离屏自己不会收到自己发出的消息，因此不会形成回环） */
  function broadcastState() {
    try {
      chrome.runtime.sendMessage(Object.assign({ type: 'AUD_STATE' }, describe()));
    } catch (err) {
      /* 无监听方：忽略 */
    }
  }

  /** 定向通知离屏（下载结果） */
  function notifyOffscreen(message) {
    try {
      chrome.runtime.sendMessage(message, () => void chrome.runtime.lastError);
    } catch (err) {
      /* ignore */
    }
  }

  function hydrate() {
    if (hydration) return hydration;
    hydration = (async () => {
      // 1) 输出格式偏好（storage.sync，由弹窗里的下拉框写入）
      try {
        if (chrome.storage && chrome.storage.sync) {
          const pref = await new Promise((resolve) => {
            chrome.storage.sync.get('yrAudioFormat', (data) => {
              if (chrome.runtime && chrome.runtime.lastError) resolve(undefined);
              else resolve(data && data.yrAudioFormat);
            });
          });
          if (FORMATS.indexOf(pref) >= 0) A.format = pref;
        }
      } catch (err) {
        /* 偏好不可用：维持默认 */
      }

      // 2) 上次会话状态（storage.session，SW 重启后补回「是否仍在录制」）
      try {
        if (!chrome.storage || !chrome.storage.session) return;
        const data = await chrome.storage.session.get(STATE_KEY);
        const saved = data && data[STATE_KEY];
        if (!saved) return;
        A.phase = saved.phase || 'idle';
        A.startedAt = Number(saved.startedAt) || 0;
        A.durationMs = Number(saved.durationMs) || 0;
        if (FORMATS.indexOf(saved.format) >= 0) A.format = saved.format;
        A.error = saved.error || null;
        A.notice = saved.notice || '';
        A.tabId = typeof saved.tabId === 'number' ? saved.tabId : null;
        // SW 重启后渲染中的电平已经失效，不必留着
        A.level = 0;
      } catch (err) {
        /* 读取失败：保持默认空闲态 */
      }
    })();
    return hydration;
  }

  // ===================== 与离屏通信 =====================

  /**
   * 向离屏发消息并等待回执；无监听方 / 超时都视为「没送到」，按需重发。
   * @returns {Promise<object|null>} null = 重试用尽仍无回执
   */
  function sendToOffscreen(message, attempts, timeoutMs) {
    const max = Math.max(1, attempts || 1);
    return new Promise((resolve) => {
      let tries = 0;

      const attempt = () => {
        tries += 1;
        let settled = false;

        const retry = () => {
          if (tries >= max) {
            resolve(null);
            return;
          }
          setTimeout(attempt, START_RETRY_MS);
        };

        let timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          retry();
        }, timeoutMs || MESSAGE_TIMEOUT_MS);

        try {
          chrome.runtime.sendMessage(message, (resp) => {
            if (settled) return;
            const err = chrome.runtime.lastError;
            settled = true;
            clearTimeout(timer);
            timer = null;
            if (err || resp === undefined) {
              retry();
              return;
            }
            resolve(resp);
          });
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            retry();
          }
        }
      };

      attempt();
    });
  }

  // ===================== 开始录制 =====================

  function isActive() {
    return ACTIVE_PHASES.indexOf(A.phase) >= 0;
  }

  function getState() {
    return Object.assign({}, describe(), { active: isActive() });
  }

  /**
   * 开始录制网页声音。
   *
   * 关键：必须在用户手势链路内**同步**申请 streamId —— 本函数由
   * chrome.runtime.onMessage 同步调用（background.js 的 YR_AUD_START 分支），
   * 因此 getMediaStreamId 仍处于手势有效期内。
   *
   * @param {number} tabId 目标标签页
   * @param {'mp3'|'wav'} format 输出格式
   * @param {(payload: object) => void} respond 回执（只回一次）
   */
  function start(tabId, format, respond) {
    let replied = false;
    const reply = (payload) => {
      if (replied) return;
      replied = true;
      try {
        respond(payload);
      } catch (err) {
        /* 弹窗已关闭：忽略 */
      }
    };

    if (isActive()) {
      reply({ ok: false, busy: true, phase: A.phase, message: '正在录制网页声音，请先点击「停止录制」。' });
      return;
    }
    if (typeof tabId !== 'number') {
      reply({ ok: false, code: 'no-tab', message: '未找到当前标签页，无法录制网页声音。' });
      return;
    }
    const videoPhase = hooks.getVideoPhase();
    if (videoPhase !== 'idle' && videoPhase !== 'error') {
      reply({
        ok: false,
        code: 'video-busy',
        message: '视频录制进行中，请先停止视频录制后再录制网页声音。',
      });
      return;
    }

    A.format = normalizeFormat(format);
    A.phase = 'starting';
    A.startedAt = 0;
    A.durationMs = 0;
    A.level = 0;
    A.error = null;
    A.notice = '';
    A.tabId = tabId;
    hooks.setBadge(true);
    persist(true);
    broadcastState();

    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      if (chrome.runtime.lastError || !streamId) {
        const message =
          (chrome.runtime.lastError && chrome.runtime.lastError.message) || '浏览器未返回可用的标签页流 ID';
        failStart(message);
        reply({ ok: false, code: 'stream-id-error', message });
        return;
      }

      hooks
        .ensureOffscreen()
        .then(() => sendToOffscreen({ type: 'AUD_START', streamId, format: A.format }, START_ATTEMPTS, MESSAGE_TIMEOUT_MS))
        .then((resp) => {
          if (resp && resp.ok) {
            reply({ ok: true, format: A.format });
            return;
          }
          // 离屏确实已在准备中（可能是本端的重发被当成第二次请求）：继续等状态广播
          if (resp && resp.busy && resp.phase === 'starting') {
            reply({ ok: true, pending: true, format: A.format });
            return;
          }
          const message =
            (resp && resp.message) ||
            (resp && resp.busy ? '离屏录制会话被占用（' + resp.phase + '）' : '离屏未确认开始录制');
          failStart(message);
          reply({ ok: false, message });
        })
        .catch((err) => {
          const message = String((err && err.message) || err);
          failStart(message);
          reply({ ok: false, code: 'offscreen-error', message });
        });
    });
  }

  function failStart(message) {
    A.phase = 'error';
    A.startedAt = 0;
    A.level = 0;
    A.error = { title: '无法开始录制', message: message || '录制启动失败，请稍后重试。' };
    hooks.setBadge(false);
    persist(true);
    broadcastState();
  }

  // ===================== 停止录制 =====================

  function stop(respond) {
    let replied = false;
    const reply = (payload) => {
      if (replied) return;
      replied = true;
      try {
        respond(payload);
      } catch (err) {
        /* ignore */
      }
    };

    if (!isActive()) {
      reply({ ok: true, phase: A.phase });
      return;
    }
    if (A.phase === 'saving' || A.phase === 'stopping') {
      // 已经在收尾：重复点击无需再转发
      reply({ ok: true, phase: A.phase });
      return;
    }

    sendToOffscreen({ type: 'AUD_STOP' }, 4, 2000).then((resp) => {
      if (!resp) {
        // 离屏已不在（SW 重启 / 文档被回收）：如实复位，避免弹窗永远停在「录制中」
        A.phase = 'idle';
        A.startedAt = 0;
        A.level = 0;
        A.error = null;
        A.notice = '录制会话已失效（未收到保存结果），请重新录制。';
        hooks.setBadge(false);
        hooks.notifyStop();
        persist(true);
        broadcastState();
        reply({ ok: false, code: 'lost', message: A.notice });
        return;
      }
      reply({ ok: true, phase: resp.phase || A.phase });
    });
  }

  /** 强制复位：解掉残留会话（弹窗在启动失败 / 卡住时使用） */
  function reset(respond) {
    const reply = (payload) => {
      try {
        respond(payload);
      } catch (err) {
        /* ignore */
      }
    };
    hooks.setBadge(false);
    hooks.notifyStop();
    notifyOffscreen({ type: 'AUD_RESET' });
    A.phase = 'idle';
    A.startedAt = 0;
    A.durationMs = 0;
    A.level = 0;
    A.error = null;
    A.notice = '已复位网页声音录制。';
    persist(true);
    broadcastState();
    reply({ ok: true });
  }

  // ===================== 状态同步（来自离屏） =====================

  /**
   * 处理离屏广播的 AUD_STATE：维护内存 / 持久化状态、徽标与通知。
   * @param {object} msg { phase, startedAt, durationMs, level, format, error, notice }
   */
  function handleState(msg) {
    if (!msg || typeof msg.phase !== 'string') return;
    const prev = A.phase;
    const phase = msg.phase;

    A.phase = phase;
    A.format = normalizeFormat(msg.format || A.format);
    if (typeof msg.level === 'number') A.level = Math.min(1, Math.max(0, msg.level));
    if (typeof msg.notice === 'string') A.notice = msg.notice;

    if (phase === 'recording') {
      A.startedAt = Number(msg.startedAt) || A.startedAt || Date.now();
      A.error = null;
      if (prev !== 'recording') hooks.setBadge(true);
    } else if (phase === 'error') {
      A.error = msg.error || { title: '录制失败', message: '' };
      A.startedAt = 0;
      A.level = 0;
    } else if (phase === 'idle') {
      A.startedAt = 0;
      A.level = 0;
      A.error = msg.error || null;
    }

    const duration = Number(msg.durationMs);
    if (Number.isFinite(duration) && duration > 0) A.durationMs = duration;
    else if (prev === 'recording' && phase !== 'recording' && A.startedAt) {
      A.durationMs = Math.max(0, Date.now() - A.startedAt);
    }

    if (phase === 'recording' && prev !== 'recording') hooks.notifyStart();
    if ((phase === 'stopping' || phase === 'saving') && prev === 'recording') hooks.notifyStop();
    if (phase === 'idle' || phase === 'error') {
      hooks.setBadge(false);
      if (prev === 'recording' || prev === 'stopping' || prev === 'saving') hooks.notifyStop();
    }

    persist(prev !== phase);
    broadcastState();
  }

  // ===================== 下载（background 代理） =====================

  /**
   * 离屏请求下载音频：由本端调用 chrome.downloads 并跟踪结果。
   * @returns {boolean} true 表示异步回执（调用方需保持消息通道）
   */
  function handleDownload(message, sendResponse) {
    const url = message && message.url;
    const filename = (message && message.filename) || '';
    if (!url) {
      try {
        sendResponse({ ok: false, message: '缺少音频数据' });
      } catch (err) {
        /* ignore */
      }
      return true;
    }

    A.downloadName = filename;
    chrome.downloads.download({ url, filename, conflictAction: 'uniquify' }, (downloadId) => {
      if (chrome.runtime.lastError || typeof downloadId !== 'number') {
        const detail = (chrome.runtime.lastError && chrome.runtime.lastError.message) || '触发下载失败';
        try {
          sendResponse({ ok: false, message: detail });
        } catch (err) {
          /* ignore */
        }
        return;
      }
      try {
        sendResponse({ ok: true, downloadId });
      } catch (err) {
        /* ignore */
      }
      watchDownload(downloadId, filename);
    });
    return true;
  }

  /**
   * 回查本次下载真实落盘的文件名。
   * 下载时给了 conflictAction:'uniquify'，若下载目录已存在同名文件，Chrome 会自动
   * 改名（`Audio-xxx (1).mp3`）——「声音裁剪」页面要覆盖的是**这个**文件，
   * 所以必须把真实文件名回传，不能只用请求时给的名字。
   */
  function resolveSavedName(downloadId, fallback, cb) {
    const done = (name) => {
      try {
        cb(name || fallback || '');
      } catch (err) {
        /* ignore */
      }
    };
    try {
      chrome.downloads.search({ id: downloadId }, (items) => {
        const item = items && items[0];
        if (!item || !item.filename) {
          done('');
          return;
        }
        const parts = String(item.filename).split(/[\\/]/);
        done(parts[parts.length - 1] || '');
      });
    } catch (err) {
      done('');
    }
  }

  function watchDownload(downloadId, requestedName) {
    const onChanged = (delta) => {
      if (!delta || delta.id !== downloadId) return;
      const current = delta.state && delta.state.current;

      if (current === 'complete') {
        chrome.downloads.onChanged.removeListener(onChanged);
        resolveSavedName(downloadId, requestedName || A.downloadName, (savedFilename) => {
          const text =
            '网页声音已保存到下载目录' +
            (A.durationMs ? '（时长 ' + formatDuration(A.durationMs) + '）' : '') +
            '。';
          A.phase = 'idle';
          A.startedAt = 0;
          A.level = 0;
          A.error = null;
          A.notice = text;
          hooks.setBadge(false);
          hooks.notifyResult(true, text);
          // savedFilename 供离屏暂存「覆盖原文件」的目标名，并让裁剪页显示正确文件名
          notifyOffscreen({
            type: 'AUD_DOWNLOAD_RESULT',
            ok: true,
            downloadId,
            savedFilename: savedFilename || '',
          });
          persist(true);
          broadcastState();
          hooks.releaseOffscreenSoon();
        });
        return;
      }

      if (current === 'interrupted') {
        chrome.downloads.onChanged.removeListener(onChanged);
        const detail = (delta.error && delta.error.current) || 'UNKNOWN';
        const text = '下载中断（' + detail + '），请检查浏览器下载设置后重试。';
        A.phase = 'error';
        A.startedAt = 0;
        A.level = 0;
        A.error = { title: '保存失败', message: text };
        A.notice = '';
        hooks.setBadge(false);
        hooks.notifyResult(false, text);
        notifyOffscreen({ type: 'AUD_DOWNLOAD_RESULT', ok: false, message: text, downloadId });
        persist(true);
        broadcastState();
        hooks.releaseOffscreenSoon();
      }
    };
    chrome.downloads.onChanged.addListener(onChanged);
  }

  // ===================== 对外接口 =====================

  /**
   * 接线：由 background.js 在启动时调用一次。
   * @param {object} handlers { ensureOffscreen, releaseOffscreenSoon, getVideoPhase, setBadge, notifyStart, notifyStop, notifyResult }
   */
  function configure(handlers) {
    if (handlers) Object.assign(hooks, handlers);
    hydrate().then(() => {
      // SW 重启后若仍在录制：恢复徽标与常驻通知（弹窗随时打开都能看到真实状态）
      if (isActive()) hooks.setBadge(true);
      if (A.phase === 'recording') hooks.notifyStart();
    });
  }

  return {
    configure,
    start,
    stop,
    reset,
    getState,
    isActive,
    handleState,
    handleDownload,
  };
})();
