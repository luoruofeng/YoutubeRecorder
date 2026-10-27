/**
 * audio/audio-analysis.js —— 音频波形与首尾静音分析（阶段十五）
 *
 * 【职责】只做纯计算，不碰 DOM、不碰编码：
 *   1. analyze(buffer)：把整段 AudioBuffer 一次性扫成「固定分辨率包络」——
 *      每 20 ms 一个窗口，记录窗口内峰值与 RMS，供波形绘制与静音检测共用。
 *      这样长音频只遍历采样点一次，改变窗口宽度 / 画布尺寸都只是重新聚合包络，
 *      不需要再碰原始 PCM。
 *   2. bucketPeaks(analysis, count)：把包络聚合成画布需要的竖条峰值。
 *   3. detectSilence(analysis, opts)：从首尾向内找第一段「持续有声」的位置，
 *      得到建议的保留区间（自动裁剪静音按钮使用）。
 *
 * 为什么不用 AnalyserNode 实时取电平：裁剪页需要「整段波形」与「整段静音判断」，
 * 实时分析只能拿到当前播放位置的瞬时值；而解码后的 AudioBuffer 已经在内存里，
 * 一次扫描即可同时得到波形与静音判定，且与播放状态解耦（未播放也能秒出结果）。
 *
 * 对外暴露 window.YRAudioAnalysis。
 */
window.YRAudioAnalysis = (() => {
  'use strict';

  /** 分析窗口长度（秒）：20 ms ≈ 一个人声基频周期量级，足以区分语音与静音 */
  const WINDOW_SEC = 0.02;

  /** 判定「有声」需要连续超过阈值的窗口时长（秒），避免一次爆音被当成起点 */
  const DEFAULT_HOLD_SEC = 0.08;

  /** 自动裁剪时保留的余量（秒）：避免把字头字尾 / 混响尾巴切得太生硬 */
  const DEFAULT_PAD_SEC = 0.12;

  /** 灵敏度档位（dBFS）：数值越小越严格（越容易把底噪也算成静音） */
  const PRESETS = [
    { value: -35, label: '保守（-35 dB）' },
    { value: -45, label: '标准（-45 dB）' },
    { value: -55, label: '激进（-55 dB）' },
  ];
  const DEFAULT_THRESHOLD_DB = -45;

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  /** RMS（0..1）→ dBFS；0 记为一个足够低的底噪值 */
  function dbFromRms(rms) {
    const v = Number(rms);
    if (!(v > 0)) return -120;
    return 20 * Math.log10(v);
  }

  /**
   * 扫描整段音频，产出固定分辨率包络。
   * @param {AudioBuffer} buffer 已解码的音频
   * @returns {{duration:number, sampleRate:number, channels:number, win:number,
   *            frames:number, peaks:Float32Array, rms:Float32Array}}
   */
  function analyze(buffer) {
    if (!buffer || typeof buffer.getChannelData !== 'function') {
      throw new Error('音频数据不可用');
    }
    const sampleRate = Math.max(1, Math.round(buffer.sampleRate || 48000));
    const channels = Math.max(1, Math.min(2, buffer.numberOfChannels || 1));
    const length = Math.max(0, buffer.length || 0);
    const win = Math.max(1, Math.round(sampleRate * WINDOW_SEC));
    const frames = Math.max(1, Math.ceil(length / win));

    const peaks = new Float32Array(frames);
    const rms = new Float32Array(frames);
    const sums = new Float64Array(frames);

    for (let c = 0; c < channels; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < frames; i++) {
        const from = i * win;
        const to = Math.min(length, from + win);
        let peak = 0;
        let sum = 0;
        for (let j = from; j < to; j++) {
          const v = data[j];
          const abs = v < 0 ? -v : v;
          if (abs > peak) peak = abs;
          sum += v * v;
        }
        if (peak > peaks[i]) peaks[i] = peak;
        sums[i] += sum;
      }
    }

    const perWindow = win * channels;
    for (let i = 0; i < frames; i++) {
      rms[i] = perWindow > 0 ? Math.sqrt(sums[i] / perWindow) : 0;
    }

    return {
      duration: sampleRate > 0 ? length / sampleRate : 0,
      sampleRate,
      channels,
      win,
      frames,
      peaks,
      rms,
    };
  }

  /**
   * 把包络聚合成画布竖条使用的一组峰值（每格取窗口峰值的最大值）。
   * @param {object} analysis analyze 的返回值
   * @param {number} count 需要的竖条数量（通常 ≈ 画布宽度 / 2）
   * @returns {Float32Array} 每格峰值（0..1）
   */
  function bucketPeaks(analysis, count) {
    const n = Math.max(1, Math.round(count) || 1);
    const out = new Float32Array(n);
    if (!analysis || !analysis.frames) return out;
    const frames = analysis.frames;
    const peaks = analysis.peaks;
    for (let i = 0; i < n; i++) {
      const from = Math.floor((i * frames) / n);
      const to = Math.min(frames, Math.max(from + 1, Math.floor(((i + 1) * frames) / n)));
      let peak = 0;
      for (let j = from; j < to; j++) {
        if (peaks[j] > peak) peak = peaks[j];
      }
      out[i] = peak;
    }
    return out;
  }

  /**
   * 首尾静音检测：给出「建议保留区间」。
   *
   * 判定方式：以 thresholdDb 为门限，从开头找第一个「连续 holdSec 都超过门限」的
   * 位置作为起点；从结尾反向找最后一个同样的位置作为终点；两端再各留 padSec 余量。
   * 连续判定可过滤单次爆音 / 点击噪声。
   *
   * @param {object} analysis analyze 的返回值
   * @param {object} [opts] { thresholdDb, padSec, holdSec }
   * @returns {{start:number, end:number, headSilence:number, tailSilence:number,
   *            allSilent:boolean, thresholdDb:number, holdSec:number}}
   */
  function detectSilence(analysis, opts) {
    const o = opts || {};
    const duration = Math.max(0, Number((analysis && analysis.duration) || 0));
    const fallback = {
      start: 0,
      end: duration,
      headSilence: 0,
      tailSilence: 0,
      allSilent: false,
      thresholdDb: DEFAULT_THRESHOLD_DB,
      holdSec: DEFAULT_HOLD_SEC,
    };
    if (!analysis || !analysis.frames || !(duration > 0)) return fallback;

    const thresholdDb = isFinite(o.thresholdDb) ? Number(o.thresholdDb) : DEFAULT_THRESHOLD_DB;
    const threshold = Math.pow(10, thresholdDb / 20); // dBFS → 线性幅度
    const padSec = Math.max(0, isFinite(o.padSec) ? Number(o.padSec) : DEFAULT_PAD_SEC);
    const holdSec = Math.max(0, isFinite(o.holdSec) ? Number(o.holdSec) : DEFAULT_HOLD_SEC);
    const holdWin = Math.max(1, Math.round(holdSec / WINDOW_SEC));

    const rms = analysis.rms;
    const frames = analysis.frames;
    const loud = (i) => rms[i] >= threshold;

    // 从头部找第一个「连续 holdWin 个窗口都有声」的位置
    let first = -1;
    let run = 0;
    for (let i = 0; i < frames; i++) {
      if (loud(i)) {
        run += 1;
        if (run >= holdWin) {
          first = i - holdWin + 1;
          break;
        }
      } else {
        run = 0;
      }
    }

    // 从尾部反向找最后一个同样的位置
    let last = -1;
    run = 0;
    for (let i = frames - 1; i >= 0; i--) {
      if (loud(i)) {
        run += 1;
        if (run >= holdWin) {
          last = i + holdWin - 1;
          break;
        }
      } else {
        run = 0;
      }
    }

    if (first < 0 || last < 0 || last < first) {
      return Object.assign({}, fallback, { allSilent: true, thresholdDb, holdSec });
    }

    const start = clamp(first * WINDOW_SEC - padSec, 0, duration);
    const end = clamp((last + 1) * WINDOW_SEC + padSec, 0, duration);

    return {
      start,
      end: Math.max(start, end),
      headSilence: start,
      tailSilence: Math.max(0, duration - end),
      allSilent: false,
      thresholdDb,
      holdSec,
    };
  }

  return {
    WINDOW_SEC,
    PRESETS,
    DEFAULT_THRESHOLD_DB,
    dbFromRms,
    analyze,
    bucketPeaks,
    detectSilence,
  };
})();
