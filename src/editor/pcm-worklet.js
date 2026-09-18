/**
 * pcm-worklet.js —— AudioWorklet 实时采集原声 PCM（阶段十三 · 真 MP3 通路）
 *
 * 【职责】把 Web Audio 图里的原声按块（4096 帧 ≈ 85 ms @48 kHz）拷成 Float32
 * 通道数组，经 port 交给编辑器主线程，再由主线程零拷贝转交给 mp3-worker.js。
 * 本文件只负责「取样」，不做任何编码，因此每次 process 的耗时恒定且极短，
 * 不会拖慢音频渲染线程。
 *
 * 【为什么不用 MediaRecorder + 解码】MP3 编码需要 PCM，而 MediaRecorder 只能
 * 产出 AAC / Opus 码流；先整段录下来再 decodeAudioData 就必须把整段音频解成
 * PCM 驻留内存（长视频直接爆内存），与本项目「边播边处理」的既有设计冲突。
 *
 * 【为什么攒够 4096 帧才发一次】AudioWorkletNode 的 process 每 128 帧调用一次
 * （≈375 次/秒 @48 kHz），逐次 postMessage 会压满消息队列；合并成 ≈12 次/秒的
 * 批量投递后，跨线程开销可以忽略。
 *
 * 依赖：无。由 editor/audio-export.js 通过 addModule(chrome.runtime.getURL(...))
 * 加载，处理器名固定为 `yr-pcm-collector`。
 */

/** 单块帧数（≈85 ms @48 kHz；128 的整数倍，便于 worklet 内部整除填充） */
const BLOCK_FRAMES = 4096;

class YRPcmCollector extends AudioWorkletProcessor {
  constructor() {
    super();
    /** 累积缓冲：一个元素对应一个声道 */
    this._planes = [];
    /** 当前块已填充的帧数 */
    this._filled = 0;
  }

  /** 把已累积的内容发回主线程（transfer 所有权，主线程无需再拷贝一次） */
  _emit() {
    if (!this._filled) return;
    const payload = this._planes.map((ch) => ch.slice(0, this._filled));
    this.port.postMessage(
      payload,
      payload.map((ch) => ch.buffer)
    );
    this._filled = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0] || input[0].length === 0) return true;

    // 通道数由上游决定（主线程已用 channelCountMode:'explicit' 固定为 2）
    if (this._planes.length !== input.length) {
      this._planes = input.map(() => new Float32Array(BLOCK_FRAMES));
      this._filled = 0;
    }

    const frames = input[0].length;
    for (let offset = 0; offset < frames; ) {
      const take = Math.min(BLOCK_FRAMES - this._filled, frames - offset);
      for (let c = 0; c < this._planes.length; c++) {
        this._planes[c].set(input[c].subarray(offset, offset + take), this._filled);
      }
      this._filled += take;
      offset += take;
      if (this._filled >= BLOCK_FRAMES) this._emit();
    }
    return true;
  }
}

registerProcessor('yr-pcm-collector', YRPcmCollector);
