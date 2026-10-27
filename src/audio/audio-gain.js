/**
 * audio/audio-gain.js —— 「音量增强」纯计算模块（阶段十六）
 *
 * 【职责】只做数值计算，不碰 DOM、不碰编码 Worker、不碰 Web Audio 图：
 *   1. 百分比 ↔ 线性增益 ↔ 分贝数 的换算（界面显示、试听、编码共用同一套口径）；
 *   2. createProcessor(percent)：返回「就地处理一小块 PCM」的函数，由
 *      audio/audio-encode.js 在投递每一块之前调用 —— 不复制整段音频，
 *      额外内存只有两个块缓冲；
 *   3. buildCurve()：预览用的 WaveShaper 曲线，与 createProcessor 调用同一个
 *      softClip()，保证「试听听到的」与「保存写进文件的」是同一套处理；
 *   4. peakInRange() / plan()：借 audio-analysis 的包络估计选区峰值，提前告诉
 *      用户"这次增强会不会触发限幅"，而不是等保存完才发现声音变糊。
 *
 * 【为什么不是简单乘一个增益】
 * 乘完超过 ±1 会被编码器裁成满幅（硬削波），产生大量奇次谐波 —— 听感就是
 * 破音、发糊、齿音刺耳。这里用「软膝」处理：
 *   |x| ≤ KNEE      → 原样输出（完全线性，一个采样都不改）
 *   |x| > KNEE      → KNEE + (CEILING-KNEE)·tanh((|x|-KNEE)/(CEILING-KNEE))
 * 曲线在 KNEE 处一阶连续（斜率仍为 1），只把极少数靠近满幅的瞬态平滑压住，
 * 因此听感是"更响"而不是"更脏"。增益不大且仍有余量时，处理是纯线性的，
 * 不引入任何失真（plan().limited 为 false 时会如实告诉用户）。
 *
 * 对外暴露 window.YRAudioGain。
 */
window.YRAudioGain = (() => {
  'use strict';

  /** 滑块区间：0% = 原始音量（不做任何处理），133% ≈ 2.33 倍 ≈ +7.3 dB */
  const MIN_PERCENT = 0;
  const MAX_PERCENT = 133;
  const STEP = 1;
  const DEFAULT_PERCENT = 0;

  /** 快捷档位（界面按钮由这份数据生成，避免文案与实现各写一份） */
  const PRESETS = [0, 25, 50, 100, 133];

  /** 软膝起点与上限（线性幅度）：0.9 以下完全不动，最高只到 0.985，留一点余量 */
  const KNEE = 0.9;
  const CEILING = 0.985;

  function clampPercent(value) {
    const v = Number(value);
    if (!isFinite(v)) return DEFAULT_PERCENT;
    const rounded = Math.round(v / STEP) * STEP;
    return Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, rounded));
  }

  /** 百分比 → 线性增益（+133% ⇒ 2.33） */
  function percentToGain(percent) {
    return 1 + clampPercent(percent) / 100;
  }

  /** 百分比 → 分贝（界面提示用；0% 为 0 dB） */
  function percentToDb(percent) {
    return 20 * Math.log10(percentToGain(percent));
  }

  /** 分贝文本：`+3.5 dB` / `0 dB` */
  function dbText(percent) {
    const db = percentToDb(percent);
    if (!(clampPercent(percent) > 0)) return '0 dB';
    return (db >= 0 ? '+' : '') + db.toFixed(1) + ' dB';
  }

  /**
   * 软膝限幅（逐采样）：小于 KNEE 时恒等，超过后平滑压向 CEILING。
   * @param {number} x 采样值（已乘过增益）
   * @returns {number} 处理后的采样值
   */
  function softClip(x) {
    const a = x < 0 ? -x : x;
    if (a <= KNEE) return x;
    const span = CEILING - KNEE;
    const y = KNEE + span * Math.tanh((a - KNEE) / span);
    return x < 0 ? -y : y;
  }

  /**
   * 生成「就地处理一块 PCM」的处理器。
   * 返回 null 表示无需处理（0%）：调用方直接投递原始数据，位精确、零开销。
   *
   * @param {number} percent 增强百分比
   * @returns {((left:Float32Array, right:Float32Array)=>void)|null}
   */
  function createProcessor(percent) {
    const gain = percentToGain(percent);
    if (!(gain > 1)) return null;
    return function process(left, right) {
      const n = left.length;
      for (let i = 0; i < n; i++) left[i] = softClip(left[i] * gain);
      if (right && right !== left) {
        const m = right.length;
        for (let i = 0; i < m; i++) right[i] = softClip(right[i] * gain);
      }
    };
  }

  /**
   * WaveShaper 曲线（预览用）。
   *
   * 只包含限幅曲线，增益由 GainNode 提供：这样拖动滑块时只改一个数字，不必
   * 每帧重建 Float32Array。输入 |x| ≤ KNEE 段曲线就是 y = x（线性插值也精确），
   * 因此"不触发限幅"的预览与原始音频完全一致。
   *
   * 唯一的口径差：WaveShaper 的输入域固定为 [-1, 1]，乘完增益后超过 ±1 的采样
   * 会被钳在曲线端点（≈0.97），而离线处理能继续压到 CEILING（0.985）。两者相差
   * 不到 0.15 dB，只发生在"本来就贴着满幅"的瞬态上，听不出区别。
   *
   * @param {number} [points] 曲线采样点（奇数，越大越平滑）
   * @returns {Float32Array}
   */
  function buildCurve(points) {
    const n = Math.max(1025, Math.round(Number(points) || 8193));
    const size = n % 2 === 0 ? n + 1 : n;
    const curve = new Float32Array(size);
    const last = size - 1;
    for (let i = 0; i < size; i++) {
      curve[i] = softClip((i / last) * 2 - 1);
    }
    return curve;
  }

  /**
   * 估计 [startSec, endSec) 区间内的峰值幅度（0..1）。
   * 直接读 audio-analysis 的 20 ms 包络，不重新扫描 PCM —— 拖动把手时也能
   * 低成本地刷新提示。
   *
   * @param {object} analysis window.YRAudioAnalysis.analyze 的返回值
   * @param {number} startSec
   * @param {number} endSec
   * @returns {number} 峰值（无数据时返回 0）
   */
  function peakInRange(analysis, startSec, endSec) {
    if (!analysis || !analysis.peaks || !(analysis.frames > 0)) return 0;
    const sampleRate = Number(analysis.sampleRate) || 0;
    const winFrames = Number(analysis.win) || 0;
    const winSec = sampleRate > 0 && winFrames > 0 ? winFrames / sampleRate : 0.02;
    const from = Math.max(0, Math.floor((Number(startSec) || 0) / winSec));
    const to = Math.min(analysis.frames, Math.max(from + 1, Math.ceil((Number(endSec) || 0) / winSec)));
    const peaks = analysis.peaks;
    let peak = 0;
    for (let i = from; i < to; i++) {
      if (peaks[i] > peak) peak = peaks[i];
    }
    return Math.min(1, peak);
  }

  /**
   * 预演：给定区间峰值与百分比，算出增益、处理后峰值、是否会触发限幅。
   *
   * @param {number} peak 选区原始峰值（0..1）
   * @param {number} percent 增强百分比
   * @returns {{percent:number, gain:number, db:number, peakBefore:number,
   *            peakAfter:number, limited:boolean}}
   */
  function plan(peak, percent) {
    const pct = clampPercent(percent);
    const gain = percentToGain(pct);
    const before = Math.min(1, Math.max(0, Number(peak) || 0));
    const boosted = before * gain;
    // 只有越过软膝起点才会被压：否则是纯线性增益，没有任何失真
    const limited = boosted > KNEE + 1e-6;
    return {
      percent: pct,
      gain,
      db: percentToDb(pct),
      peakBefore: before,
      peakAfter: Math.min(1, softClip(boosted)),
      limited,
    };
  }

  return {
    MIN_PERCENT,
    MAX_PERCENT,
    STEP,
    DEFAULT_PERCENT,
    PRESETS,
    KNEE,
    CEILING,
    clampPercent,
    percentToGain,
    percentToDb,
    dbText,
    softClip,
    createProcessor,
    buildCurve,
    peakInRange,
    plan,
  };
})();
