/**
 * audio-export.js —— 把视频原声提取为独立音频文件（阶段十三）
 *
 * 【要解决的问题】
 * 保存剪辑后的 MP4 时，用户往往还想要一份「只有声音」的音频文件
 * （听内容 / 导入播客 / 转文字）。编辑窗口底部勾选「同时保存音频」即可。
 *
 * 【为什么可以输出真 MP3 了】
 * 浏览器**不存在**原生 MP3 编码能力：Chromium 内置的 ffmpeg 只带 MP3 解码器
 * （不含 LAME 编码器），WebCodecs AudioEncoder 也不提供 mp3 编码，
 * MediaRecorder 全系列只有 AAC / Opus。因此这里内置了一份纯 JS 的 MP3 编码器
 * （`vendor/lamejs.min.js`，lamejs 1.2.1，LGPL-3.0，未做任何修改）——
 * 这是整个项目**唯一**的第三方代码，只为兑现「同时保存 MP3」这一个承诺，
 * 且以本地文件形式随扩展打包（MV3 禁止引用远程脚本）。
 *
 * 输出格式仍保留**运行时探测 + 候选链**，首个可用者即最终输出格式：
 *   1. 内置 lamejs（AudioWorklet 采 PCM + Worker 编码）→ .mp3  ← 主通路
 *   2. audio/mpeg                    → .mp3（浏览器原生支持时才走，目前 Chrome 不支持）
 *   3. audio/mp4;codecs=mp4a.40.2    → .m4a（AAC-LC，兜底通路）
 *   4. audio/webm;codecs=opus        → .weba
 *   5. audio/ogg;codecs=opus         → .ogg
 *   6. audio/webm                    → .weba
 * 主通路所需的任何一环（AudioWorklet / Worker / lamejs / 采样率）缺失，都会在
 * **播放开始之前**判定，并自动退回 MediaRecorder 候选链，界面文案也据实显示扩展名。
 *
 * 【为什么是「边播边录」而不是离线解码】
 * 导出内核（exporter.js）本来就要把选区实时播放一遍才能重编码画面；音频提取
 * 搭同一次播放的顺风车：MP3 通路在 Web Audio 图上再挂一个采集节点（AudioWorklet），
 * 兜底通路复用 Web Audio 已取出的音轨再挂一个纯音频 MediaRecorder，二者都与主录制
 * 同时起停 —— 不额外播放、不额外等待，也不需要把整段音频解码成 PCM 进内存
 * （长视频那样做会直接爆内存）。
 *
 * 依赖：`vendor/lamejs.min.js`、`editor/pcm-worklet.js`、`editor/mp3-worker.js`。
 * 对外暴露 window.YRAudioExport。
 */
window.YRAudioExport = (() => {
  'use strict';

  /**
   * 首选目标：内置 MP3 编码器。
   * `via: 'lame'` 表示走 AudioWorklet 采 PCM → Worker 编码的通路（见 recordMp3）。
   */
  const MP3_TARGET = { mime: 'audio/mpeg', ext: 'mp3', label: '内置 lamejs 实时编码', via: 'lame' };

  /** 兜底候选链（优先级从高到低；label 用于界面文案） */
  const RECORDER_FORMATS = [
    { mime: 'audio/mpeg', ext: 'mp3', label: 'MP3' },
    { mime: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a', label: 'M4A（AAC）' },
    { mime: 'audio/mp4', ext: 'm4a', label: 'M4A（AAC）' },
    { mime: 'audio/webm;codecs=opus', ext: 'weba', label: 'WebM（Opus）' },
    { mime: 'audio/ogg;codecs=opus', ext: 'ogg', label: 'OGG（Opus）' },
    { mime: 'audio/webm', ext: 'weba', label: 'WebM（Opus）' },
  ];

  /** MediaRecorder 兜底通路的音频码率：192 kbps 对纯人声与音乐都够用 */
  const AUDIO_BITS_PER_SECOND = 192000;

  /** MP3 码率（kbps）：与兜底通路保持一致 */
  const MP3_BITRATE_KBPS = 192;

  /** MP3 输出声道数（固定立体声；单声道源在 Web Audio 图中已被上混） */
  const MP3_CHANNELS = 2;

  /** lamejs（MPEG-1 Layer III）支持的采样率；不在此列说明环境异常，直接回退 */
  const MP3_SAMPLE_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

  /** 分片落盘间隔（ms）：与录制 / 导出内核保持一致 */
  const CHUNK_MS = 1000;

  /** 编码 Worker 就绪握手超时（ms） */
  const WORKER_READY_TIMEOUT_MS = 5000;

  /** 停止采集后等待跨线程 PCM 队列排空的时长（ms，大于一个采集块 ≈85 ms） */
  const PCM_DRAIN_MS = 300;

  /** 等待 Worker 处理完全部已投递 PCM 的上限（ms） */
  const PCM_ACK_TIMEOUT_MS = 2000;

  /** 等待 MP3 冲刷结果的上限（ms） */
  const MP3_FINISH_TIMEOUT_MS = 15000;

  /** 「同时保存音频」偏好在 storage.sync 中的键名与默认值（默认勾选） */
  const PREF_KEY = 'yrSaveAudio';
  const PREF_DEFAULT = true;

  /** 缓存探测结果：undefined = 尚未探测；null = 无可用格式 */
  let cachedTarget;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 某 MIME 是否可被本机 MediaRecorder 编码（探测异常一律视为不支持） */
  function isSupported(mime) {
    try {
      return (
        typeof MediaRecorder !== 'undefined' &&
        typeof MediaRecorder.isTypeSupported === 'function' &&
        MediaRecorder.isTypeSupported(mime)
      );
    } catch (err) {
      return false;
    }
  }

  /**
   * 内置 MP3 通路是否具备运行条件。
   * 只做能力判断（不加载模块）：lamejs 已由 editor.html 本地引入，Worker 与
   * AudioWorklet 的可用性在 `prepareMp3` 里再逐项落实，任一环节失败都会回退。
   */
  function canEncodeMp3() {
    try {
      return (
        typeof Worker === 'function' &&
        typeof AudioWorkletNode === 'function' &&
        typeof chrome !== 'undefined' &&
        !!chrome.runtime &&
        typeof chrome.runtime.getURL === 'function' &&
        !!window.lamejs &&
        typeof window.lamejs.Mp3Encoder === 'function'
      );
    } catch (err) {
      return false;
    }
  }

  /**
   * 探测并缓存可用的音频输出格式（首选内置 MP3，其次 MediaRecorder 候选链）。
   * @returns {{mime: string, ext: string, label: string, via?: string} | null}
   *          null 表示本机无可用音频编码器
   */
  function pickFormat() {
    if (cachedTarget === undefined) {
      if (canEncodeMp3()) cachedTarget = MP3_TARGET;
      else cachedTarget = RECORDER_FORMATS.find((f) => isSupported(f.mime)) || null;
    }
    return cachedTarget;
  }

  /**
   * 依据 MediaRecorder 实际返回的容器类型回推扩展名
   * （recorder.mimeType 常带 `;codecs=...` 参数，不能用候选表直接等值匹配）。
   */
  function extForMime(mime, fallbackExt) {
    const normalized = String(mime || '').toLowerCase();
    for (const f of RECORDER_FORMATS) {
      if (normalized.indexOf(f.mime.toLowerCase()) === 0) return f.ext;
    }
    if (/^audio\/mpeg/.test(normalized)) return 'mp3';
    if (/^audio\/mp4/.test(normalized)) return 'm4a';
    if (/^audio\/ogg/.test(normalized)) return 'ogg';
    if (/^audio\/webm/.test(normalized)) return 'weba';
    return fallbackExt || 'weba';
  }

  /**
   * 由视频文件名推导音频文件名：同名不同扩展名
   * （`2026-09-18 YouTube.mp4` → `2026-09-18 YouTube.mp3`）。
   */
  function audioFileName(videoFilename, ext) {
    const raw = String(videoFilename || '');
    const base = raw.replace(/\.[A-Za-z0-9]+$/, '') || 'video';
    return base + '.' + (ext || 'weba');
  }

  /**
   * 读取「同时保存音频」偏好（缺失 / 非法一律回退默认值 true）。
   * @returns {Promise<boolean>}
   */
  function readPref() {
    return new Promise((resolve) => {
      try {
        if (!chrome || !chrome.storage || !chrome.storage.sync) {
          resolve(PREF_DEFAULT);
          return;
        }
        chrome.storage.sync.get(PREF_KEY, (data) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve(PREF_DEFAULT);
            return;
          }
          const value = data ? data[PREF_KEY] : undefined;
          resolve(typeof value === 'boolean' ? value : PREF_DEFAULT);
        });
      } catch (err) {
        resolve(PREF_DEFAULT);
      }
    });
  }

  /**
   * 写入「同时保存音频」偏好（下次打开编辑窗口沿用）。
   * @param {boolean} enabled
   * @returns {Promise<void>}
   */
  function writePref(enabled) {
    return new Promise((resolve) => {
      try {
        if (!chrome || !chrome.storage || !chrome.storage.sync) {
          resolve();
          return;
        }
        chrome.storage.sync.set({ [PREF_KEY]: !!enabled }, () => resolve());
      } catch (err) {
        resolve();
      }
    });
  }

  // ===================== 主通路：内置 lamejs 编码 MP3 =====================

  /** 等待编码 Worker 的加载握手（失败 / 超时一律返回 false） */
  function waitWorkerReady(worker) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), WORKER_READY_TIMEOUT_MS);
      const finish = (ok) => {
        clearTimeout(timer);
        worker.onmessage = null;
        worker.onerror = null;
        resolve(ok);
      };
      worker.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.ev === 'ready') finish(!!msg.lame);
        else if (msg.ev === 'error') finish(false);
      };
      worker.onerror = () => finish(false);
    });
  }

  /**
   * 准备 MP3 通路（**播放开始前**完成，任何一环失败都返回 null 让调用方回退）：
   * 加载 AudioWorklet 模块 → 建采集节点（先不接线）→ 起编码 Worker 并握手 → 建编码器。
   * @param {AudioContext} context 导出复用的音频上下文（由调用方在用户手势内创建）
   * @param {MediaStreamTrack} audioTrack 原片音轨
   * @returns {Promise<object|null>}
   */
  async function prepareMp3(context, audioTrack) {
    let worker = null;
    let source = null;
    let node = null;
    let sink = null;
    const cleanupPartial = () => {
      if (worker) {
        try {
          worker.terminate();
        } catch (err) {
          /* ignore */
        }
      }
      for (const n of [source, node, sink]) {
        if (!n) continue;
        try {
          n.disconnect();
        } catch (err) {
          /* ignore */
        }
      }
    };

    try {
      if (!context || context.state === 'closed') return null;
      if (!context.audioWorklet || typeof context.audioWorklet.addModule !== 'function') return null;
      if (MP3_SAMPLE_RATES.indexOf(context.sampleRate) < 0) return null;

      await context.audioWorklet.addModule(chrome.runtime.getURL('editor/pcm-worklet.js'));

      // 从「导出内核已取出的音轨」再取一路音频图；主线程不碰采样数据，只做转发
      source = context.createMediaStreamSource(new MediaStream([audioTrack]));
      node = new AudioWorkletNode(context, 'yr-pcm-collector', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [MP3_CHANNELS],
        channelCount: MP3_CHANNELS,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
      // 采集节点的输出必须连到 destination 才会被驱动；gain = 0 保证完全静音
      sink = context.createGain();
      sink.gain.value = 0;

      worker = new Worker(chrome.runtime.getURL('editor/mp3-worker.js'));
      const ready = await waitWorkerReady(worker);
      if (!ready) {
        cleanupPartial();
        return null;
      }
      worker.postMessage({
        cmd: 'init',
        channels: MP3_CHANNELS,
        sampleRate: context.sampleRate,
        kbps: MP3_BITRATE_KBPS,
      });
      return { context, source, node, sink, worker };
    } catch (err) {
      cleanupPartial();
      return null;
    }
  }

  /**
   * 跑完一次 MP3 采集+编码会话：与调用方的 `runTask`（播放 + 主录制）同起同止。
   * 进入本函数即意味着 `runTask` 必定且只执行一次。
   * @param {object} session prepareMp3 的产物
   * @param {() => Promise<void>} runTask
   * @returns {Promise<{blob: Blob, mime: string, ext: string} | null>}
   */
  async function runMp3Session(session, runTask) {
    const { context, source, node, sink, worker } = session;
    let sent = 0;
    let acked = 0;
    let failure = null;
    let resolveDone = null;
    let result = null;

    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });

    node.port.onmessage = (ev) => {
      const planes = ev.data;
      if (!Array.isArray(planes) || !planes.length || !planes[0]) return;
      const left = planes[0];
      const right = planes[1] || planes[0];
      const transfer = [];
      for (const plane of planes) if (plane && plane.buffer) transfer.push(plane.buffer);
      sent += 1;
      try {
        worker.postMessage({ cmd: 'pcm', left, right }, transfer);
      } catch (err) {
        sent -= 1;
        failure = failure || err;
      }
    };

    worker.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.ev === 'written') {
        acked += 1;
      } else if (msg.ev === 'done') {
        result = msg;
        if (resolveDone) resolveDone();
      } else if (msg.ev === 'error') {
        failure = failure || new Error(msg.error || 'MP3 编码失败');
        if (resolveDone) resolveDone();
      }
    };
    worker.onerror = () => {
      failure = failure || new Error('MP3 编码工作线程异常');
      if (resolveDone) resolveDone();
    };

    // 接线后才会有 PCM 产出（音轨在视频未播放时不产生数据）
    source.connect(node);
    node.connect(sink);
    sink.connect(context.destination);

    let taskError = null;
    try {
      await runTask();
    } catch (err) {
      taskError = err;
    }

    /** 断开音频图（停采集） */
    const teardown = () => {
      for (const n of [source, node, sink]) {
        try {
          n.disconnect();
        } catch (err) {
          /* ignore */
        }
      }
    };

    // 主任务已经失败：不再等音频，立刻收摊并把原始错误抛回（错误要尽快上报）
    if (taskError) {
      teardown();
      try {
        worker.terminate();
      } catch (err) {
        /* ignore */
      }
      throw taskError;
    }

    teardown();
    // 断图之后队列里可能还压着几个采集块：先让它们送达并转发完，再清空回调
    await sleep(PCM_DRAIN_MS);
    const ackDeadline = Date.now() + PCM_ACK_TIMEOUT_MS;
    while (!failure && sent !== acked && Date.now() < ackDeadline) await sleep(20);
    node.port.onmessage = null;

    try {
      worker.postMessage({ cmd: 'finish' });
    } catch (err) {
      failure = failure || err;
      if (resolveDone) resolveDone();
    }
    await Promise.race([done, sleep(MP3_FINISH_TIMEOUT_MS)]);

    try {
      worker.terminate();
    } catch (err) {
      /* ignore */
    }

    if (failure) return null;
    if (!result || !result.bytes) return null;
    return {
      blob: new Blob([result.data], { type: MP3_TARGET.mime }),
      mime: MP3_TARGET.mime,
      ext: MP3_TARGET.ext,
    };
  }

  // ===================== 兜底通路：MediaRecorder =====================

  /**
   * MediaRecorder 兜底通路：从候选链挑首个受支持格式录一份音频。
   * 与主通路语义一致——`runTask` 必定且只执行一次。
   * @returns {Promise<{blob: Blob, mime: string, ext: string} | null>}
   */
  async function recordWithRecorder(audioTrack, runTask) {
    const target = RECORDER_FORMATS.find((f) => isSupported(f.mime));
    if (!target) {
      await runTask();
      return null;
    }

    const stream = new MediaStream([audioTrack]);
    let recorder = null;
    try {
      recorder = new MediaRecorder(stream, {
        mimeType: target.mime,
        audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
      });
    } catch (err) {
      try {
        // isTypeSupported 与真实构造能力偶有不一致：退回不指定 mimeType 的默认参数
        recorder = new MediaRecorder(stream, { audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
      } catch (err2) {
        await runTask(); // 连默认参数都构造不出来：正常完成主流程，仅放弃音频
        return null;
      }
    }

    const chunks = [];
    recorder.ondataavailable = (ev) => {
      if (ev && ev.data && ev.data.size > 0) chunks.push(ev.data);
    };
    const stopped = new Promise((resolve) => {
      recorder.onstop = () => resolve();
    });

    recorder.start(CHUNK_MS);
    let taskError = null;
    try {
      await runTask();
    } catch (err) {
      taskError = err;
    } finally {
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch (err) {
        /* ignore */
      }
    }
    await stopped;

    // 主任务失败时把原始错误抛给调用方，避免被音频问题掩盖
    if (taskError) throw taskError;

    const mime = recorder.mimeType || target.mime;
    const blob = new Blob(chunks, { type: mime });
    if (!blob.size) return null;
    return { blob, mime, ext: extForMime(mime, target.ext) };
  }

  // ===================== 对外入口 =====================

  /**
   * 用「一次播放」把音轨录成独立音频文件：与调用方的主录制同时开始、同时结束。
   *
   * 语义为**尽力而为**：音频只是附加产物，任何「音频环节」的问题都不会让
   * 调用方少录一次播放 —— runTask 必定且只执行一次。
   * 因此本函数只在 runTask 自身失败时抛错（那是主流程的真实失败）；
   * 编码通路不可用 / 结果为空一律返回 null，由调用方降级为提示。
   *
   * @param {MediaStreamTrack} audioTrack 原片音轨（MediaElementAudioSourceNode 取出）
   * @param {() => Promise<void>} runTask 本次播放的完整任务（起播 → 等主录制结束）
   * @param {AudioContext} [audioContext] MP3 通路复用导出内核的音频上下文（可选）
   * @returns {Promise<{blob: Blob, mime: string, ext: string} | null>} null = 未能提取到音频
   */
  async function recordAudio(audioTrack, runTask, audioContext) {
    const target = pickFormat();
    if (!target || !audioTrack) {
      await runTask();
      return null;
    }

    if (target.via === 'lame') {
      const session = await prepareMp3(audioContext, audioTrack);
      if (session) return runMp3Session(session, runTask);
      // 准备阶段（尚未播放）失败：安全回退到 MediaRecorder 候选链
    }
    return recordWithRecorder(audioTrack, runTask);
  }

  return {
    MP3_TARGET,
    RECORDER_FORMATS,
    FORMATS: RECORDER_FORMATS,
    PREF_KEY,
    PREF_DEFAULT,
    canEncodeMp3,
    pickFormat,
    extForMime,
    audioFileName,
    readPref,
    writePref,
    recordAudio,
  };
})();
