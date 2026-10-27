/**
 * audio/recorder.js —— 「录制网页声音」离屏录制核心（音频专用）
 *
 * 【职责】
 * 把 background 在用户点击「录制网页声音」时生成的 tabCapture streamId 换成真实
 * MediaStream，只取音频轨，实时编码为 MP3 或 WAV，最后把 Blob 交给 background
 * 触发下载。本文件与视频录制（offscreen.js）**完全独立**：各自持有状态机、各自
 * 响应自己的消息类型（AUD_*）、各自广播自己的状态（AUD_STATE），互不干扰。
 *
 * 【为什么不能和视频录制同时进行】
 * chrome.tabCapture 对同一个标签页只能有一路消费者，因此互斥由 background 保证
 * （见 audio/background-audio.js 的 start 与 background.js 的 requestStart）。
 *
 * 数据流：
 *   AUD_START(streamId, format)
 *     ─▶ navigator.mediaDevices.getUserMedia({audio: tab, video: false})
 *     ─▶ AudioContext + MediaStreamSource ──▶ destination（把声音还给扬声器）
 *                                        └──▶ 采集节点（AudioWorklet / ScriptProcessor）
 *     ─▶ 编码 Worker（MP3: editor/mp3-worker.js + lamejs / WAV: audio/wav-worker.js）
 *     ─▶ AUD_STOP → 冲刷编码器 → Blob → AUD_DOWNLOAD_FILE（background 代理下载）
 *     ─▶ AUD_DOWNLOAD_RESULT → 回到 idle 并释放全部资源
 *
 * 【为什么不用 MediaRecorder】
 * 浏览器没有 MP3 编码器（MediaRecorder 只能出 AAC / Opus），而需求是 MP3 / WAV，
 * 所以必须自己拿到 PCM 再编码。主线程只负责「转发 + 算电平」，编码全在 Worker，
 * 长时间录制也不会拖慢离屏页面。
 *
 * 【为什么必须把音频接回 destination】
 * tabCapture 会把标签页声音从系统混音中摘除（防止重复发声），若不接回扬声器，
 * 用户会以为网页被静音了。接一个 0 增益节点则是为了让采集节点被驱动。
 */
(() => {
  'use strict';

  /** 输出格式表：worker 决定编码器，ext / mime 决定扩展名与 Blob 类型 */
  const FORMATS = {
    mp3: { ext: 'mp3', mime: 'audio/mpeg', label: 'MP3', worker: 'editor/mp3-worker.js', channels: 2 },
    wav: { ext: 'wav', mime: 'audio/wav', label: 'WAV', worker: 'audio/wav-worker.js', channels: 2 },
  };

  /** 默认输出格式（用户未选择或选择非法时） */
  const DEFAULT_FORMAT = 'mp3';

  /** PCM 采集通路：AudioWorklet 优先，ScriptProcessorNode 兜底（见 buildTap） */
  const WORKLET_URL = 'editor/pcm-worklet.js';
  const WORKLET_PROCESSOR = 'yr-pcm-collector';

  /** MP3 码率（kbps）与目标采样率（lamejs 仅支持到 48 kHz） */
  const MP3_KBPS = 192;
  const TARGET_SAMPLE_RATE = 48000;

  /** 超时与节拍 */
  const WORKER_READY_TIMEOUT_MS = 5000; // 编码 Worker 握手
  const ENCODE_DONE_TIMEOUT_MS = 30000; // 冲刷编码器（WAV 需拼接全部数据块）
  const PCM_DRAIN_MS = 250; // 断图后等待跨线程队列排空（> 一个采集块 ≈85 ms）
  const PCM_ACK_TIMEOUT_MS = 3000; // 等待 Worker 处理完已投递 PCM 的上限
  const TICK_MS = 500; // 录制中状态 / 电平广播节拍

  /** 电平视觉增益：普通人声 / 音乐的 RMS 约 0.05~0.3，乘 2.4 后条形起伏才明显 */
  const LEVEL_BOOST = 2.4;

  /**
   * 录制状态机。
   * idle → starting → recording → stopping → saving → idle
   * 任一步失败 → error（可由下一次 start 自愈）
   */
  const A = {
    phase: 'idle',
    format: DEFAULT_FORMAT,
    startedAt: 0, // 进入 recording 的时刻
    durationMs: 0, // 最近一次录制时长（结束后保留展示）
    level: 0, // 0~1 实时电平（弹窗画音量条）
    error: null, // { title, message }
    notice: '', // 最近一条提示（保存成功等）
    tabStream: null, // tabCapture 返回的原始流（可能含视频轨，仅用于释放）
    audioTrack: null, // 实际消费的音轨
    audioCtx: null, // 回放 + 采集共用的音频上下文
    sourceNode: null, // MediaStreamSource（音轨 → 音频图）
    collectorNode: null, // AudioWorkletNode 或 ScriptProcessorNode
    sinkNode: null, // 0 增益汇点（驱动采集节点）
    worker: null, // 编码 Worker
    sent: 0, // 已投递给 Worker 的 PCM 块数
    acked: 0, // Worker 已确认处理完的块数
    encodeError: null, // Worker 侧异常（编码失败时置位）
    resolveEncode: null, // finish 的等待者
    pendingUrl: null, // 待下载的 blob URL（下载结果回来后回收）
    pendingBlob: null, // 待下载的音频数据（下载成功后暂存给「声音裁剪」页面）
    filename: '', // 本次下载文件名
    tickTimer: null, // 录制中的状态广播定时器
  };

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 诊断日志：控制台 + 经 YR_LOG 由 background 打印（与视频侧口径一致） */
  function dlog(text) {
    try {
      console.log('[YR-audio]', text);
      chrome.runtime.sendMessage({ type: 'YR_LOG', text: '[audio] ' + String(text) });
    } catch (err) {
      /* ignore */
    }
  }

  function normalizeFormat(value) {
    return FORMATS[value] ? value : DEFAULT_FORMAT;
  }

  /** 当前录制时长：录制中按 now - startedAt 实时算，其它状态用上次结果 */
  function currentDuration() {
    if (A.phase === 'recording' && A.startedAt) return Date.now() - A.startedAt;
    return A.durationMs;
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.round((ms || 0) / 1000));
    return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
  }

  /** 状态快照（广播给 background 维护全局状态、给弹窗渲染） */
  function describe() {
    return {
      phase: A.phase,
      format: A.format,
      startedAt: A.startedAt,
      durationMs: currentDuration(),
      level: A.level,
      error: A.error,
      notice: A.notice,
    };
  }

  function broadcastState() {
    try {
      chrome.runtime.sendMessage(Object.assign({ type: 'AUD_STATE' }, describe()));
    } catch (err) {
      /* 页面卸载竞态：忽略 */
    }
  }

  function startTick() {
    stopTick();
    A.tickTimer = window.setInterval(() => {
      if (A.phase !== 'recording') return;
      broadcastState();
    }, TICK_MS);
  }

  function stopTick() {
    if (A.tickTimer) {
      window.clearInterval(A.tickTimer);
      A.tickTimer = null;
    }
  }

  // ===================== 资源释放 =====================

  /** 断开采集 / 回放节点（停止产生 PCM，但不影响已缓冲数据） */
  function teardownTap() {
    const node = A.collectorNode;
    A.collectorNode = null;
    if (node) {
      try {
        if (node.port) node.port.onmessage = null; // AudioWorkletNode
        else node.onaudioprocess = null; // ScriptProcessorNode
      } catch (err) {
        /* ignore */
      }
      try {
        node.disconnect();
      } catch (err) {
        /* ignore */
      }
    }
    for (const n of [A.sourceNode, A.sinkNode]) {
      if (!n) continue;
      try {
        n.disconnect();
      } catch (err) {
        /* ignore */
      }
    }
    A.sourceNode = null;
    A.sinkNode = null;
  }

  /** 停止并释放标签页流（必须显式 stop，否则浏览器持续显示捕获指示） */
  function releaseTracks() {
    const stream = A.tabStream;
    const track = A.audioTrack;
    A.tabStream = null;
    A.audioTrack = null;
    if (track) {
      try {
        track.removeEventListener('ended', onTrackEnded);
      } catch (err) {
        /* ignore */
      }
    }
    if (!stream) return;
    for (const t of stream.getTracks()) {
      try {
        t.stop();
      } catch (err) {
        /* ignore */
      }
    }
  }

  function closeContext() {
    const ctx = A.audioCtx;
    A.audioCtx = null;
    if (!ctx) return;
    try {
      if (ctx.state !== 'closed') ctx.close().catch(() => {});
    } catch (err) {
      /* ignore */
    }
  }

  function terminateWorker() {
    const worker = A.worker;
    A.worker = null;
    if (!worker) return;
    try {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    } catch (err) {
      /* ignore */
    }
  }

  function revokePendingUrl() {
    if (A.pendingUrl) {
      try {
        URL.revokeObjectURL(A.pendingUrl);
      } catch (err) {
        /* ignore */
      }
      A.pendingUrl = null;
    }
    A.pendingBlob = null;
  }

  /** 释放全部资源（不改动 phase / notice / error，供各条收尾路径复用） */
  function cleanupSession() {
    stopTick();
    teardownTap();
    terminateWorker();
    releaseTracks();
    closeContext();
    revokePendingUrl();
    A.sent = 0;
    A.acked = 0;
    A.encodeError = null;
    A.resolveEncode = null;
    A.level = 0;
  }

  // ===================== 采集通路 =====================

  /**
   * 用 service worker 生成的 streamId 换取标签页媒体流，**只要音频**。
   * 个别平台拒绝「仅音频」的标签页捕获：退回「音频 + 视频」请求，视频轨仅用于
   * 维持捕获（不做任何渲染），结束时统一 stop。
   */
  async function captureTabAudio(streamId) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('当前离屏页面不支持 getUserMedia，无法捕获标签页声音。请重新加载扩展后重试。');
    }
    const constraintsOf = (withVideo) => ({
      audio: {
        mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId },
      },
      video: withVideo
        ? { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } }
        : false,
    });
    try {
      return await navigator.mediaDevices.getUserMedia(constraintsOf(false));
    } catch (err) {
      dlog('仅音频捕获失败（' + String((err && err.message) || err) + '），改用「音频 + 视频」方式');
      return navigator.mediaDevices.getUserMedia(constraintsOf(true));
    }
  }

  /** 捕获失败原因的可读化 */
  function explainCaptureError(err) {
    const msg = String((err && err.message) || err || '');
    if (/gesture|interaction|activation/i.test(msg)) {
      return '浏览器要求捕获必须由用户手势触发。\n请直接点击扩展图标弹窗中的「录制网页声音」。';
    }
    if (/permission|denied|not allowed/i.test(msg)) {
      return '捕获被拒绝：请确认扩展权限（tabCapture）已开启，并重新点击「录制网页声音」。';
    }
    if (/circular|already/i.test(msg)) {
      return '该标签页正在被其它录制流程占用，请先停止后再试。';
    }
    return msg || '未知浏览器错误。';
  }

  /**
   * 建立 PCM 采集：把音轨接进音频图，采一块给一块。
   * 优先 AudioWorklet（editor/pcm-worklet.js，每块 4096 帧 ≈85 ms）；不可用时
   * 退回 ScriptProcessorNode（已废弃但 Chromium 仍提供），两条通路的输出格式一致。
   */
  async function buildTap(ctx) {
    const channels = FORMATS[A.format].channels;
    const sourceNode = ctx.createMediaStreamSource(new MediaStream([A.audioTrack]));
    A.sourceNode = sourceNode;
    // 把捕获到的声音还给扬声器：tabCapture 会把标签页从系统混音中摘除
    sourceNode.connect(ctx.destination);

    // 采集中点必须接到 destination 才会被驱动；gain = 0 保证完全静音
    const sinkNode = ctx.createGain();
    sinkNode.gain.value = 0;
    sinkNode.connect(ctx.destination);
    A.sinkNode = sinkNode;

    if (ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
      try {
        await ctx.audioWorklet.addModule(chrome.runtime.getURL(WORKLET_URL));
        const node = new AudioWorkletNode(ctx, WORKLET_PROCESSOR, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [channels],
          channelCount: channels,
          channelCountMode: 'explicit',
          channelInterpretation: 'speakers',
        });
        node.port.onmessage = (ev) => {
          const planes = ev.data;
          onPcm(Array.isArray(planes) ? planes : []);
        };
        sourceNode.connect(node);
        node.connect(sinkNode);
        A.collectorNode = node;
        dlog('PCM 采集通路：AudioWorklet');
        return;
      } catch (err) {
        dlog('AudioWorklet 不可用（' + String((err && err.message) || err) + '），改用 ScriptProcessorNode');
      }
    }

    const node = ctx.createScriptProcessor(4096, channels, channels);
    node.onaudioprocess = (ev) => {
      const input = ev.inputBuffer;
      // 必须拷贝：inputBuffer 的通道数据会在下一次回调时被覆盖
      const left = new Float32Array(input.getChannelData(0));
      const right = input.numberOfChannels > 1 ? new Float32Array(input.getChannelData(1)) : new Float32Array(left);
      onPcm([left, right]);
    };
    sourceNode.connect(node);
    node.connect(sinkNode);
    A.collectorNode = node;
    dlog('PCM 采集通路：ScriptProcessorNode（兜底）');
  }

  /**
   * 收到一块 PCM：先算电平（transfer 之后 buffer 就被移交，不能再读），
   * 再零拷贝转交给编码 Worker。
   */
  function onPcm(planes) {
    if (!A.worker) return;
    if (A.phase !== 'starting' && A.phase !== 'recording') return;
    const left = planes && planes[0];
    if (!left || !left.length) return;
    const right = planes[1] || left;

    let sum = 0;
    for (let i = 0; i < left.length; i++) sum += left[i] * left[i];
    const rms = Math.sqrt(sum / left.length);
    A.level = Math.min(1, rms * LEVEL_BOOST);

    const transfer = [];
    for (const plane of planes) if (plane && plane.buffer) transfer.push(plane.buffer);
    A.sent += 1;
    try {
      A.worker.postMessage({ cmd: 'pcm', left, right }, transfer);
    } catch (err) {
      A.sent -= 1;
      A.encodeError = A.encodeError || err;
    }
  }

  // ===================== 编码 Worker =====================

  /** Worker 的消息处理：累加 ack、收尾 done / error（创建后立即挂上，见 createEncoder） */
  function handleWorkerMessage(ev) {
    const msg = ev.data || {};
    if (msg.ev === 'written') {
      A.acked += 1;
      return;
    }
    if (msg.ev === 'done') {
      if (A.resolveEncode) A.resolveEncode(msg);
      return;
    }
    if (msg.ev === 'error') {
      A.encodeError = A.encodeError || new Error(msg.error || '音频编码失败');
      if (A.resolveEncode) A.resolveEncode(null);
    }
  }

  /**
   * 创建编码 Worker 并完成握手 + 初始化。
   * @param {string} format 输出格式键（mp3 / wav）
   * @param {number} sampleRate 音频上下文采样率
   * @returns {Promise<Worker|null>} null 表示本机无法编码（调用方按失败处理）
   */
  function createEncoder(format, sampleRate) {
    return new Promise((resolve) => {
      let worker = null;
      let settled = false;
      let timer = null;

      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (timer) window.clearTimeout(timer);
        if (!ok) {
          try {
            if (worker) worker.terminate();
          } catch (err) {
            /* ignore */
          }
          resolve(null);
          return;
        }
        worker.onmessage = handleWorkerMessage;
        worker.onerror = () => {
          A.encodeError = A.encodeError || new Error('音频编码工作线程异常');
          if (A.resolveEncode) A.resolveEncode(null);
        };
        try {
          worker.postMessage({
            cmd: 'init',
            channels: FORMATS[format].channels,
            sampleRate,
            kbps: MP3_KBPS,
          });
          resolve(worker);
        } catch (err) {
          try {
            worker.terminate();
          } catch (e) {
            /* ignore */
          }
          resolve(null);
        }
      };

      try {
        worker = new Worker(chrome.runtime.getURL(FORMATS[format].worker));
      } catch (err) {
        resolve(null);
        return;
      }
      timer = window.setTimeout(() => finish(false), WORKER_READY_TIMEOUT_MS);
      worker.onerror = () => finish(false);
      worker.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.ev !== 'ready') return;
        // mp3-worker 用 lame 字段表示编码器是否可用，wav-worker 用 ok
        const ok = msg.lame === undefined ? msg.ok !== false : !!msg.lame;
        finish(ok);
      };
    });
  }

  /** 冲刷编码器，等它把整段音频交回来 */
  async function finishEncode() {
    const worker = A.worker;
    if (!worker) return null;
    const done = new Promise((resolve) => {
      A.resolveEncode = resolve;
    });
    try {
      worker.postMessage({ cmd: 'finish' });
    } catch (err) {
      A.encodeError = A.encodeError || err;
      A.resolveEncode = null;
      return null;
    }
    const result = await Promise.race([done, sleep(ENCODE_DONE_TIMEOUT_MS).then(() => null)]);
    A.resolveEncode = null;
    if (A.encodeError) {
      dlog('编码失败：' + String((A.encodeError && A.encodeError.message) || A.encodeError));
      return null;
    }
    return result;
  }

  // ===================== 失败 / 复位 =====================

  /** 进入错误态：释放资源并广播，弹窗展示 title + message */
  function fail(title, message) {
    cleanupSession();
    A.phase = 'error';
    A.startedAt = 0;
    A.error = { title: title || '录制失败', message: message || '' };
    A.notice = '';
    broadcastState();
    dlog('失败：' + title + ' | ' + String(message || '').slice(0, 120));
  }

  /**
   * 强制复位：丢弃当前会话（不导出），回到空闲。
   * 供弹窗的「强制复位」与 background 的残留会话清理使用。
   */
  function forceReset(notice) {
    dlog('forceReset（phase=' + A.phase + '）');
    cleanupSession();
    A.phase = 'idle';
    A.startedAt = 0;
    A.durationMs = 0;
    A.error = null;
    A.notice = notice || '';
    broadcastState();
  }

  // ===================== 开始录制 =====================

  /** 音轨被浏览器中断（页面跳转 / 捕获被系统收回）→ 自动收尾并保存 */
  function onTrackEnded() {
    if (A.phase !== 'recording') return;
    dlog('音轨已中断，自动停止并保存');
    A.notice = '标签页声音捕获已中断，正在保存已录内容…';
    stop();
  }

  /**
   * 开始录制网页声音。
   * @param {string} streamId background 生成的标签页流 ID
   * @param {'mp3'|'wav'} format 输出格式
   * @returns {Promise<{ok:boolean, busy?:boolean, phase?:string, message?:string, format?:string}>}
   */
  async function start(streamId, format) {
    if (A.phase !== 'idle' && A.phase !== 'error') {
      return { ok: false, busy: true, phase: A.phase };
    }
    if (!streamId) {
      return { ok: false, message: '缺少可用的标签页流标识，请重新点击「录制网页声音」。' };
    }

    cleanupSession();
    A.format = normalizeFormat(format);
    A.phase = 'starting';
    A.startedAt = 0;
    A.durationMs = 0;
    A.error = null;
    A.notice = '';
    broadcastState();
    dlog('AUD_START 到达：format=' + A.format);

    // 1) 换取标签页音频流
    let stream = null;
    try {
      stream = await captureTabAudio(streamId);
    } catch (err) {
      const message = explainCaptureError(err);
      fail('无法捕获网页声音', message);
      return { ok: false, message };
    }
    if (A.phase !== 'starting') {
      // 等待期间已被 AUD_RESET / 新一轮开始打断：立刻归还捕获资源
      for (const t of stream.getTracks()) {
        try {
          t.stop();
        } catch (err) {
          /* ignore */
        }
      }
      return { ok: false, busy: true, phase: A.phase };
    }

    A.tabStream = stream;
    const track = stream.getAudioTracks()[0];
    if (!track) {
      fail('无法捕获网页声音', '浏览器未返回该标签页的音频轨道。\n请确认页面确实在播放声音（部分受保护内容不允许捕获）。');
      return { ok: false, message: '未捕获到音频轨道' };
    }
    A.audioTrack = track;
    try {
      track.addEventListener('ended', onTrackEnded);
    } catch (err) {
      /* ignore */
    }

    // 2) 音频上下文（固定 48 kHz，兼顾 lamejs 采样率支持）
    let ctx = null;
    try {
      const AudioContextCtor = window.AudioContext || window['webkitAudioContext'];
      if (!AudioContextCtor) throw new Error('当前环境不支持 Web Audio');
      try {
        ctx = new AudioContextCtor({ sampleRate: TARGET_SAMPLE_RATE, latencyHint: 'playback' });
      } catch (err) {
        ctx = new AudioContextCtor(); // 个别版本不支持指定采样率
      }
      A.audioCtx = ctx;
      if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
      dlog('音频上下文就绪：state=' + ctx.state + '，sampleRate=' + ctx.sampleRate);
    } catch (err) {
      fail('音频初始化失败', String((err && err.message) || err));
      return { ok: false, message: '音频初始化失败' };
    }

    // 3) 编码 Worker 必须先就绪，否则采集到的前几块 PCM 会丢失
    const worker = await createEncoder(A.format, ctx.sampleRate);
    if (A.phase !== 'starting') {
      // 等待期间被复位打断：立即释放，别把会话留在半启动状态
      if (worker) {
        try {
          worker.terminate();
        } catch (err) {
          /* ignore */
        }
      }
      releaseTracks();
      closeContext();
      return { ok: false, busy: true, phase: A.phase };
    }
    if (!worker) {
      fail('无法编码音频', '当前环境未能启动 ' + FORMATS[A.format].label + ' 编码器，请重新加载扩展后重试。');
      return { ok: false, message: '编码器不可用' };
    }
    A.worker = worker;

    // 4) 建立采集通路
    try {
      await buildTap(ctx);
    } catch (err) {
      fail('音频采集初始化失败', String((err && err.message) || err));
      return { ok: false, message: '音频采集初始化失败' };
    }

    A.phase = 'recording';
    A.startedAt = Date.now();
    startTick();
    broadcastState();
    dlog('开始录制网页声音（' + FORMATS[A.format].label + '）');
    return { ok: true, format: A.format };
  }

  // ===================== 停止 / 保存 =====================

  function buildFilename() {
    const stamp = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return (
      'Audio-' +
      stamp.getFullYear() +
      pad(stamp.getMonth() + 1) +
      pad(stamp.getDate()) +
      '-' +
      pad(stamp.getHours()) +
      pad(stamp.getMinutes()) +
      pad(stamp.getSeconds()) +
      '.' +
      FORMATS[A.format].ext
    );
  }

  /** 把 Blob 交给 background 触发下载（离屏无法直接调用 chrome.downloads） */
  function download(blob) {
    let url = '';
    try {
      url = URL.createObjectURL(blob);
    } catch (err) {
      fail('保存失败', '无法为音频数据创建临时地址。');
      return;
    }
    A.pendingUrl = url;
    A.pendingBlob = blob; // 下载成功后用它暂存给「声音裁剪」页面
    A.filename = buildFilename();
    dlog('触发下载：' + A.filename + '（size=' + blob.size + '）');
    try {
      chrome.runtime.sendMessage(
        { type: 'AUD_DOWNLOAD_FILE', url, filename: A.filename, size: blob.size },
        (resp) => {
          if (chrome.runtime.lastError || !resp || !resp.ok) {
            const message =
              (resp && resp.message) ||
              (chrome.runtime.lastError && chrome.runtime.lastError.message) ||
              '无法触发下载';
            fail('保存失败', message + '\n请检查浏览器下载设置后重试。');
          }
          // 成功时等 AUD_DOWNLOAD_RESULT（background 监听下载完成 / 中断后下发）
        }
      );
    } catch (err) {
      fail('保存失败', String((err && err.message) || err));
    }
  }

  /**
   * 下载成功收尾（阶段十五「保存后裁剪」的数据交接）：
   * 把刚保存的音频写入 OPFS（见 shared/pending-audio.js），完成后向 background 广播
   * YR_AUDIO_PENDING —— background 据此**在新标签页**打开「声音裁剪」页面；
   * 写入失败（环境不支持 OPFS / 配额不足）则静默结束，只保留下载结果，不打扰用户。
   *
   * 之所以在离屏做（而不是让裁剪页自己去读磁盘）：扩展无权读取已下载的文件内容
   * （chrome.downloads 只暴露元数据），而 Blob 又无法跨上下文传输。
   *
   * @param {Blob} blob 刚落盘的音频数据
   * @param {string} filename Chrome 实际使用的文件名（用于「覆盖原文件」）
   */
  async function finishSavedAudio(blob, filename) {
    let persisted = false;
    if (blob && blob.size && window.YRPendingAudio) {
      try {
        persisted = await window.YRPendingAudio.save(blob, {
          filename: filename || '',
          mime: FORMATS[A.format].mime,
          format: A.format,
          ext: FORMATS[A.format].ext,
          durationMs: A.durationMs,
          overwrite: true,
        });
        dlog('待裁剪音频已暂存 OPFS（persisted=' + persisted + '）');
      } catch (err) {
        persisted = false;
        dlog('待裁剪音频暂存失败：' + String((err && err.message) || err));
      }
    }
    if (persisted) {
      // 裁剪页已（即将）在新标签页打开：补一条更贴合下一步的提示（弹窗不一定还开着）
      A.notice =
        '网页声音已保存（时长 ' +
        formatDuration(A.durationMs) +
        '），已在新标签页打开「声音裁剪」。';
      broadcastState();
    }
    try {
      chrome.runtime.sendMessage({
        type: 'YR_AUDIO_PENDING',
        ok: !!persisted,
        filename: persisted ? filename || '' : '',
      });
    } catch (err) {
      /* 广播失败不影响主流程 */
    }
  }

  /**
   * 停止录制并保存。
   * 状态推进全部通过 AUD_STATE 广播，调用方（消息处理）无需等待编码完成。
   */
  async function stop() {
    if (A.phase === 'starting') {
      // 还没进入 recording：直接放弃（例如用户点了停止 / 启动途中反悔）
      forceReset('已取消本次网页声音录制。');
      return;
    }
    if (A.phase !== 'recording') return;

    A.phase = 'stopping';
    A.durationMs = A.startedAt ? Date.now() - A.startedAt : 0;
    stopTick();
    broadcastState();
    dlog('停止录制（时长 ' + formatDuration(A.durationMs) + '）');

    // 先停采集，再等 Worker 把已投递的 PCM 处理完（否则尾音会被丢掉）
    teardownTap();
    await sleep(PCM_DRAIN_MS);
    const deadline = Date.now() + PCM_ACK_TIMEOUT_MS;
    while (A.sent !== A.acked && !A.encodeError && Date.now() < deadline) await sleep(20);

    const result = await finishEncode();
    terminateWorker();
    releaseTracks();
    closeContext();
    A.level = 0;

    if (!result) {
      fail('音频编码失败', '未能生成音频数据，请重新录制（若持续失败，可改用另一种输出格式）。');
      return;
    }
    const blob =
      result.blob || (result.data ? new Blob([result.data], { type: FORMATS[A.format].mime }) : null);
    if (!blob || !blob.size) {
      fail('录制结果为空', '没有捕获到有效的音频数据（可能录制时长过短或页面处于静音状态）。');
      return;
    }

    A.phase = 'saving';
    broadcastState();
    download(blob);
  }

  // ===================== 消息路由 =====================

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return;

    switch (message.type) {
      case 'AUD_START': {
        // background 转发（用户手势链路内已申请好 streamId）；回执在真正进入 recording 后才发
        start(message.streamId, message.format)
          .then((resp) => {
            try {
              sendResponse(resp || { ok: false });
            } catch (err) {
              /* 通道已关：忽略 */
            }
          })
          .catch((err) => {
            const msg = String((err && err.message) || err);
            fail('无法开始录制', msg);
            try {
              sendResponse({ ok: false, message: msg });
            } catch (e) {
              /* ignore */
            }
          });
        return true; // 异步回执
      }

      case 'AUD_STOP': {
        // 立刻回执：编码 / 下载可能要好几秒，进度由 AUD_STATE 广播推进
        try {
          sendResponse({ ok: true, phase: A.phase });
        } catch (err) {
          /* ignore */
        }
        stop();
        break;
      }

      case 'AUD_RESET': {
        forceReset('已复位网页声音录制。');
        try {
          sendResponse({ ok: true });
        } catch (err) {
          /* ignore */
        }
        break;
      }

      case 'AUD_GET_STATE': {
        try {
          sendResponse(Object.assign({ ok: true }, describe()));
        } catch (err) {
          /* ignore */
        }
        break;
      }

      case 'AUD_DOWNLOAD_RESULT': {
        // 由 background 在下载完成 / 中断后下发
        if (A.phase !== 'saving') break;
        // 先取出本轮数据（revokePendingUrl 会一并清掉 pendingBlob）
        const savedBlob = A.pendingBlob;
        const savedName = message.savedFilename || A.filename;
        revokePendingUrl();
        A.startedAt = 0;
        if (message.ok) {
          A.phase = 'idle';
          A.error = null;
          A.notice = '网页声音已保存到下载目录（时长 ' + formatDuration(A.durationMs) + '）。';
        } else {
          A.phase = 'error';
          A.error = { title: '保存失败', message: message.message || '下载中断，请检查浏览器下载设置。' };
          A.notice = '';
        }
        broadcastState();
        // 保存成功 → 交给「声音裁剪」页面（写入 OPFS 后由 background 打开新标签页）
        if (message.ok) finishSavedAudio(savedBlob, savedName);
        break;
      }

      default:
        break;
    }
    return false;
  });

  dlog('音频录制模块已就绪');
})();
