/**
 * audio/wav-worker.js —— WAV（16-bit PCM）编码工作线程
 *
 * 【职责】把主线程送来的 Float32 PCM 块转成 16-bit 有符号整数、按声道交织后
 * 暂存，结束时补上 RIFF 表头交回一个完整的 .wav Blob。
 *
 * 【消息协议】与 editor/mp3-worker.js 完全一致，因此 audio/recorder.js 可以用
 * 同一套代码驱动两种输出格式：
 *   主线程 → 本线程
 *     {cmd:'init', channels, sampleRate}   重置编码器（每次录制一次）
 *     {cmd:'pcm', left:Float32Array, right:Float32Array}  追加一块 PCM（transfer）
 *     {cmd:'finish'}                       冲刷并交回整段 WAV
 *   本线程 → 主线程
 *     {ev:'ready', ok:boolean}             加载完成
 *     {ev:'written', frames}               一块 PCM 已转换完（主线程据此确认队列排空）
 *     {ev:'done', blob, bytes}             完整 WAV（Blob 跨线程克隆，浏览器内部零拷贝）
 *     {ev:'error', error}
 *
 * 【为什么 WAV 也放进 Worker】WAV 不压缩，唯一的开销是「Float32 → Int16 + 交织」；
 * 1 小时立体声 48 kHz 的样本量若在主线程逐块转换会持续占用主线程，离屏页面虽然
 * 不渲染，但没有理由让它忙等。放进 Worker 后主线程只做转发。
 *
 * 【内存】WAV 是未压缩格式：立体声 48 kHz 16-bit ≈ 11 MB/分钟。这里**不做二次
 * 拷贝**——每块 PCM 立即转成「已交织的 Int16Array」留在本地，结束时用一个 Blob
 * 把表头与各块拼起来（Blob 由浏览器管理，可自动落到磁盘），避免再开一份与录制
 * 时长等大的连续内存。
 */

/** 声道数（由 init 决定，固定 1 或 2） */
let channels = 2;

/** 采样率（写进 WAV 表头） */
let sampleRate = 48000;

/** 已交织的 16-bit PCM 数据块（Int16Array），按到达顺序拼接即为音频数据区 */
let blocks = [];

/** 累计帧数（不含声道展开） */
let frames = 0;

/** 统一上报异常：主线程据此放弃本次产物 */
function fail(err) {
  self.postMessage({ ev: 'error', error: String((err && err.message) || err) });
}

/** Float32（[-1,1]）→ Int16（WAV / lamejs 的通用整数格式） */
function toInt16(v) {
  return v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32767);
}

/**
 * 把左右声道交织成一块 Int16（左、右、左、右…）。
 * WAV 的数据区就是这种排列，提前交织可以省掉结束时的整段重排。
 */
function interleave(left, right) {
  const n = left.length;
  const out = new Int16Array(n * channels);
  if (channels === 1) {
    for (let i = 0; i < n; i++) out[i] = toInt16(left[i]);
    return out;
  }
  for (let i = 0; i < n; i++) {
    out[i * 2] = toInt16(left[i]);
    out[i * 2 + 1] = toInt16(right[i]);
  }
  return out;
}

/** 写 4 字节 ASCII 标识（RIFF / WAVE / fmt / data） */
function writeAscii(view, offset, text) {
  for (let i = 0; i < 4; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

/** 构造 44 字节标准 PCM WAV 头 */
function buildHeader(dataBytes) {
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);
  const blockAlign = channels * 2; // 每帧字节数
  const byteRate = sampleRate * blockAlign;
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true); // 后续字节数
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // fmt 块长度
  view.setUint16(20, 1, true); // 1 = PCM（无压缩）
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // 位深
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);
  return buffer;
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  try {
    if (msg.cmd === 'init') {
      channels = msg.channels === 1 ? 1 : 2;
      sampleRate = Number(msg.sampleRate) || 48000;
      blocks = [];
      frames = 0;
      return;
    }

    if (msg.cmd === 'pcm') {
      const left = msg.left;
      if (!left || !left.length) return;
      const right = msg.right || left;
      blocks.push(interleave(left, right));
      frames += left.length;
      self.postMessage({ ev: 'written', frames: left.length });
      return;
    }

    if (msg.cmd === 'finish') {
      const dataBytes = frames * channels * 2;
      const parts = [buildHeader(dataBytes)];
      for (const block of blocks) parts.push(block);
      const blob = new Blob(parts, { type: 'audio/wav' });
      blocks = [];
      frames = 0;
      self.postMessage({ ev: 'done', blob, bytes: blob.size }, []);
      return;
    }
  } catch (err) {
    fail(err);
  }
};

// 握手：本线程没有外部依赖，加载完即可用
self.postMessage({ ev: 'ready', ok: true });
