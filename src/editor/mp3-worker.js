/**
 * mp3-worker.js —— 内置 MP3 编码工作线程（阶段十三 · 真 MP3 通路）
 *
 * 【职责】用本地内置的 lamejs（`vendor/lamejs.min.js`）把主线程送来的 PCM 块
 * 编码成 MPEG-1 Layer III（.mp3）码流。
 *
 * 【为什么必须放在 Worker 里】导出画面靠 requestAnimationFrame 逐帧 drawImage，
 * 而 lamejs 是纯 JS 编码器，编码 1 秒音频要占用主线程 20~50 ms；直接在编辑器主
 * 线程里编码会让 canvas 掉帧、成片卡顿。放进 Worker 后主线程只负责转发 PCM，
 * 画面节奏完全不受影响。
 *
 * 【消息协议】主线程 → 本线程
 *   {cmd:'init', channels, sampleRate, kbps}           建立编码器（每次导出一次）
 *   {cmd:'pcm', left:Float32Array, right:Float32Array} 追加一段 PCM（transfer）
 *   {cmd:'finish'}                                     冲刷尾巴并交回整段 MP3
 * 本线程 → 主线程
 *   {ev:'ready', lame:boolean}  加载完成；lame 为假表示编码器未就绪
 *   {ev:'written', frames}      一条 pcm 已编码完（主线程据此确认队列排空）
 *   {ev:'done', data:ArrayBuffer, bytes}  完整 MP3（transfer）
 *   {ev:'error', error}
 *
 * 依赖：`vendor/lamejs.min.js`（同源扩展资源，importScripts 同步加载）。
 */

importScripts(new URL('../vendor/lamejs.min.js', self.location.href).href);

let encoder = null;
let channels = 2;
let chunks = [];
let bytes = 0;

/** 统一上报异常：主线程据此放弃音频产物，但不会影响视频导出 */
function fail(err) {
  self.postMessage({ ev: 'error', error: String((err && err.message) || err) });
}

/** Float32（[-1,1]）→ Int16 PCM（lamejs 的输入格式） */
function toInt16(plane) {
  const out = new Int16Array(plane.length);
  for (let i = 0; i < plane.length; i++) {
    const v = plane[i];
    out[i] = v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32767);
  }
  return out;
}

/** 收集编码输出（lamejs 每次返回一段 Int8Array） */
function push(data) {
  if (data && data.length) {
    chunks.push(data);
    bytes += data.length;
  }
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  try {
    if (msg.cmd === 'init') {
      channels = msg.channels === 1 ? 1 : 2;
      chunks = [];
      bytes = 0;
      encoder = new lamejs.Mp3Encoder(channels, msg.sampleRate, msg.kbps);
      return;
    }

    if (msg.cmd === 'pcm') {
      if (!encoder) return;
      const left = msg.left;
      const right = msg.right || left;
      if (!left || !left.length) return;
      if (channels === 1) {
        push(encoder.encodeBuffer(toInt16(left)));
      } else {
        push(encoder.encodeBuffer(toInt16(left), toInt16(right)));
      }
      self.postMessage({ ev: 'written', frames: left.length });
      return;
    }

    if (msg.cmd === 'finish') {
      if (encoder) push(encoder.flush());
      const out = new Uint8Array(bytes);
      let offset = 0;
      for (const c of chunks) {
        out.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), offset);
        offset += c.byteLength;
      }
      chunks = [];
      bytes = 0;
      encoder = null;
      self.postMessage({ ev: 'done', data: out.buffer, bytes: out.byteLength }, [out.buffer]);
      return;
    }
  } catch (err) {
    fail(err);
  }
};

// 握手：加载成功且编码器可用才通知主线程；否则主线程回退到 MediaRecorder 链路
self.postMessage({ ev: 'ready', lame: typeof lamejs !== 'undefined' && !!lamejs.Mp3Encoder });
