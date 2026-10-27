/**
 * audio/audio-encode.js —— 把「解码后的 PCM + 选区」离线编码成 MP3 / WAV（阶段十五）
 *
 * 【为什么是离线编码】
 * 视频裁剪（editor/exporter.js）必须把选区实时播一遍才能重编码画面，音频则不需要：
 * 裁剪页面已经为了画波形把整段音频解码成了 AudioBuffer，直接按采样点切片交给编码
 * Worker 即可 —— 不播放、不等待、不依赖扬声器（静音环境同样可用），而且比实时录制
 * 精确得多（选区边界严格按采样点对齐，不会漂移）。
 *
 * 【复用既有编码器，不新增依赖】
 * - MP3：`editor/mp3-worker.js` + 内置 `vendor/lamejs.min.js`（浏览器没有原生 MP3
 *   编码能力，这是整个项目唯一的第三方代码）；
 * - WAV：`audio/wav-worker.js`（16-bit PCM，写标准 RIFF 头）。
 * 两个 Worker 的消息协议完全一致（init / pcm / finish），因此这里用同一段驱动代码，
 * 只是 init 参数不同 —— 与 audio/recorder.js 的双格式录制是同一套约定。
 *
 * 【背压】编码远慢于主线程投递，若一次性把整段音频都 postMessage 过去，Worker 内部
 * 会积压与时长成正比的 PCM 副本。因此限制「已投递未确认」的块数（MAX_IN_FLIGHT），
 * 超了就等一下 acked 回执 —— 内存占用与音频时长无关。
 *
 * 【可选的逐块处理（transform）】本模块不认识"音量增强"这类业务概念，只提供一个
 * 钩子：opts.transform(left, right) 会在每一块投递前被就地调用（例如应用增益）。
 * 这样"怎么改音频"留在 audio/audio-gain.js，"怎么编码"留在本文件，二者互不依赖；
 * 处理按块进行，额外内存只有两个块缓冲，不会因为整段复制而翻倍。
 *
 * 对外暴露 window.YRAudioEncode = { FORMATS, extFor, canEncodeMp3, encode, cancel }。
 */
window.YRAudioEncode = (() => {
  'use strict';

  /** 输出格式表（与录制侧 audio/recorder.js 的 FORMATS 保持一致） */
  const FORMATS = {
    mp3: {
      ext: 'mp3',
      mime: 'audio/mpeg',
      label: 'MP3',
      worker: 'editor/mp3-worker.js',
      kbps: 192,
    },
    wav: {
      ext: 'wav',
      mime: 'audio/wav',
      label: 'WAV（无压缩）',
      worker: 'audio/wav-worker.js',
    },
  };

  /** lamejs（MPEG-1 Layer III）支持的采样率；不在此列直接报错，不产出坏文件 */
  const MP3_SAMPLE_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

  /** 每块投递的帧数（≈ 0.34 s @48 kHz）：足够大以减少消息开销，又不至于让回执太迟 */
  const CHUNK_FRAMES = 16384;

  /** 已投递但未确认的最大块数（背压窗口） */
  const MAX_IN_FLIGHT = 6;

  const READY_TIMEOUT_MS = 6000;
  const ACK_TIMEOUT_MS = 8000;
  const FINISH_TIMEOUT_MS = 60000;

  /** 当前正在执行的编码任务（供 cancel 使用；同一时刻只允许一个） */
  let active = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  function normalizeFormat(format) {
    return FORMATS[format] ? format : 'mp3';
  }

  /** 格式 → 扩展名 */
  function extFor(format) {
    return FORMATS[normalizeFormat(format)].ext;
  }

  /** 内置 MP3 通路是否具备运行条件（Worker + lamejs 已由页面加载） */
  function canEncodeMp3() {
    try {
      return (
        typeof Worker === 'function' &&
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

  /** 等待编码 Worker 的加载握手（失败 / 超时返回 false） */
  function waitReady(worker) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
      const finish = (ok) => {
        clearTimeout(timer);
        worker.onmessage = null;
        worker.onerror = null;
        resolve(ok);
      };
      worker.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.ev === 'ready') finish(!!(msg.lame === undefined ? true : msg.lame));
        else if (msg.ev === 'error') finish(false);
      };
      worker.onerror = () => finish(false);
    });
  }

  /**
   * 把 [start, end) 区间编码成音频文件。
   *
   * @param {AudioBuffer} buffer 已解码的音频
   * @param {object} opts { start, end, format, onProgress, transform }
   * @param {(ratio:number)=>void} [opts.onProgress] 进度（0..1）
   * @param {(left:Float32Array, right:Float32Array)=>void} [opts.transform]
   *        逐块「就地」处理器（可选）：每块 PCM 投递前调用一次。传入的是本函数
   *        自己的临时缓冲副本（不修改调用方的 AudioBuffer），因此可安全改写。
   * @returns {Promise<{blob:Blob, mime:string, ext:string, format:string}>}
   */
  async function encode(buffer, opts) {
    if (active) throw new Error('已有一次编码在进行中');
    const o = opts || {};
    const format = normalizeFormat(o.format);
    const f = FORMATS[format];

    if (!buffer || typeof buffer.getChannelData !== 'function') {
      throw new Error('音频数据不可用，请重新选择文件');
    }
    if (format === 'mp3' && !canEncodeMp3()) {
      throw new Error('内置 MP3 编码器未能加载，请重新加载扩展后再试');
    }

    const sampleRate = Math.max(1, Math.round(buffer.sampleRate || 48000));
    if (format === 'mp3' && MP3_SAMPLE_RATES.indexOf(sampleRate) < 0) {
      throw new Error('采样率 ' + sampleRate + ' Hz 不受 MP3 编码器支持');
    }

    const channels = Math.max(1, Math.min(2, buffer.numberOfChannels || 1));
    const total = Math.max(0, buffer.length || 0);
    const duration = sampleRate > 0 ? total / sampleRate : 0;
    const endSec = isFinite(o.end) ? Number(o.end) : duration;
    const from = clamp(Math.round((isFinite(o.start) ? Number(o.start) : 0) * sampleRate), 0, total);
    const to = clamp(Math.round(endSec * sampleRate), from, total);
    if (to - from < 2) throw new Error('所选区间太短，无法导出');

    // 可选的逐块处理器（音量增强等）：null 表示原样投递，不做任何额外拷贝
    const transform = typeof o.transform === 'function' ? o.transform : null;

    const worker = new Worker(chrome.runtime.getURL(f.worker));
    const job = { worker, cancelled: false, wake: null };
    active = job;

    try {
      const ready = await waitReady(worker);
      if (!ready) throw new Error(f.label + ' 编码器未能启动，请重新加载扩展后再试');
      if (job.cancelled) throw new Error('已取消导出');

      worker.postMessage({ cmd: 'init', channels, sampleRate, kbps: f.kbps });

      const left = buffer.getChannelData(0);
      const right = channels > 1 ? buffer.getChannelData(1) : left;

      let sent = 0;
      let acked = 0;
      let ackedFrames = 0;
      let failure = null;
      let result = null;
      let settle = null;
      const done = new Promise((resolve) => {
        settle = resolve;
      });
      job.wake = () => settle();

      worker.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.ev === 'written') {
          acked += 1;
          ackedFrames += Number(msg.frames) || 0;
          if (typeof o.onProgress === 'function') {
            try {
              o.onProgress(clamp(ackedFrames / (to - from), 0, 0.98));
            } catch (err) {
              /* 进度回调异常不影响编码 */
            }
          }
        } else if (msg.ev === 'done') {
          result = msg;
          settle();
        } else if (msg.ev === 'error') {
          failure = new Error(msg.error || '编码失败');
          settle();
        }
      };
      worker.onerror = () => {
        failure = new Error('编码工作线程异常');
        settle();
      };

      // 逐块处理用的临时缓冲（按需分配、按块复用，长度随最后一块可能变短）
      let scratchL = null;
      let scratchR = null;

      let cursor = from;
      while (cursor < to) {
        if (job.cancelled) throw new Error('已取消导出');
        if (failure) break;
        const stop = Math.min(to, cursor + CHUNK_FRAMES);
        // 注意：subarray 与 AudioBuffer 共享底层内存，这里不 transfer（保持可重复裁剪）
        let chunkL = left.subarray(cursor, stop);
        let chunkR = right.subarray(cursor, stop);
        if (transform) {
          // 处理必须发生在本函数自己的副本上：绝不能改到调用方的 AudioBuffer，
          // 否则"试听 / 下次保存 / 撤销"都会被这一次编辑污染。
          const n = stop - cursor;
          if (!scratchL || scratchL.length !== n) {
            scratchL = new Float32Array(n);
            scratchR = new Float32Array(n);
          }
          scratchL.set(chunkL);
          if (channels > 1) scratchR.set(chunkR);
          try {
            // 单声道时把同一个数组传两次，处理器内部会跳过重复遍历
            transform(scratchL, channels > 1 ? scratchR : scratchL);
          } catch (err) {
            throw new Error('音频处理失败：' + String((err && err.message) || err));
          }
          chunkL = scratchL;
          chunkR = channels > 1 ? scratchR : scratchL;
        }
        // 结构化克隆会复制 TypedArray，因此复用 scratch 缓冲是安全的
        worker.postMessage({ cmd: 'pcm', left: chunkL, right: chunkR });
        sent += 1;
        cursor = stop;
        // 背压：Worker 处理不过来的话先等一下确认回执，避免积压整段 PCM
        while (!failure && sent - acked > MAX_IN_FLIGHT) {
          if (job.cancelled) throw new Error('已取消导出');
          await sleep(8);
        }
      }

      if (failure) throw failure;

      // 等最后几块确认处理完再冲刷，避免尾巴丢失
      const deadline = Date.now() + ACK_TIMEOUT_MS;
      while (acked < sent && Date.now() < deadline) await sleep(10);

      try {
        worker.postMessage({ cmd: 'finish' });
      } catch (err) {
        throw new Error('编码器已关闭，未能生成文件');
      }
      await Promise.race([done, sleep(FINISH_TIMEOUT_MS)]);
      if (job.cancelled) throw new Error('已取消导出');
      if (failure) throw failure;
      if (!result) throw new Error('编码超时，未能生成音频文件');

      const blob =
        result.blob instanceof Blob ? result.blob : new Blob([result.data], { type: f.mime });
      if (!blob || !blob.size) throw new Error('编码结果为空');

      if (typeof o.onProgress === 'function') {
        try {
          o.onProgress(1);
        } catch (err) {
          /* ignore */
        }
      }
      return { blob, mime: f.mime, ext: f.ext, format };
    } finally {
      try {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      } catch (err) {
        /* ignore */
      }
      if (active === job) active = null;
    }
  }

  /** 取消进行中的编码（Worker 立即终止，encode 以「已取消导出」拒绝） */
  function cancel() {
    const job = active;
    if (!job) return false;
    job.cancelled = true;
    try {
      job.worker.terminate();
    } catch (err) {
      /* ignore */
    }
    if (typeof job.wake === 'function') job.wake();
    return true;
  }

  return { FORMATS, extFor, canEncodeMp3, encode, cancel };
})();
