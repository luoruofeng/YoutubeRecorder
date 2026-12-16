/**
 * exporter.js —— 时间区间裁剪导出内核（阶段十二）
 *
 * 思路与本项目录制内核同源：不引第三方库，纯浏览器原生「重编码」——
 * 用隐藏 <video> 播放原片并 seek 到选区起点，视频帧逐帧画进 canvas，
 * 音频经 MediaElementAudioSourceNode → MediaStreamDestination 取出，
 * 再把 canvas.captureStream(30) 的视频轨与音频轨合流交给 MediaRecorder，
 * 录到选区终点即得到「只含所选区间」的新文件。最后用 chrome.downloads
 * 覆盖保存原文件（MP4 环境），格式回退（WebM）时另存新名。
 *
 * 阶段十三：支持导出音频（opts.exportAudio）。音频提取搭**同一次播放**的顺风车 ——
 * 主通路在 Web Audio 图上再挂一个 AudioWorklet 采集节点，由 Worker 里的内置
 * lamejs 编码成真 MP3；兜底通路复用同一音轨再挂一个纯音频 MediaRecorder。
 * 两条链路都与主录制同时起停，因此不额外播放一遍、不额外等待
 * （详见 editor/audio-export.js）。
 *
 * 阶段十四：支持导出字幕（opts.exportSubtitle）。本机（端上）语音识别同样搭
 * 同一次播放的顺风车：把上面取出的同一条音轨交给 SpeechRecognition 采集，
 * 播放结束后序列化成 .srt 与 .txt（详见 editor/subtitle-export.js）。
 * 音频与字幕两条旁路由 composeBypasses 组合，主播放（playAndRecord）恰好只执行一次。
 *
 * 说明：浏览器没有「按帧无损切割」的容器级能力，裁剪 = 二次编码，
 * 导出耗时接近视频实际时长，属正常现象。
 *
 * 对外暴露 window.YRExporter.exportClip(opts) → Promise<result>。
 */
window.YRExporter = (() => {
  'use strict';

  /** 兜底保存名：video + 年月日时分秒（video-YYYYMMDD-HHmmss） */
  function defaultVideoName() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return (
      'video-' +
      now.getFullYear() +
      pad(now.getMonth() + 1) +
      pad(now.getDate()) +
      '-' +
      pad(now.getHours()) +
      pad(now.getMinutes()) +
      pad(now.getSeconds())
    );
  }

  /** 输出格式候选链（与 offscreen.js 保持一致：mp4(H.264/AAC) 优先，逐级回退 webm） */
  const MIME_CANDIDATES = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1.4d401f,mp4a.40.2',
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];

  const TARGET_FPS = 30;

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  /** 带超时的事件等待 */
  function waitEvent(target, name, timeoutMs, errMsg) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        target.removeEventListener(name, handler);
        reject(new Error(errMsg || '等待 ' + name + ' 超时'));
      }, timeoutMs || 8000);
      function handler() {
        clearTimeout(timer);
        target.removeEventListener(name, handler);
        resolve();
      }
      target.addEventListener(name, handler);
    });
  }

  /** 轮询等待条件成立 */
  function waitUntil(fn, timeoutMs, errMsg) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        let ok = false;
        try {
          ok = fn();
        } catch (err) {
          ok = false;
        }
        if (ok) {
          resolve();
          return;
        }
        if (Date.now() - start > (timeoutMs || 8000)) {
          reject(new Error(errMsg || '等待条件超时'));
          return;
        }
        setTimeout(tick, 50);
      };
      tick();
    });
  }

  /** 逐个候选构造 MediaRecorder（探测构造都纳入循环，逐级回退） */
  function createRecorder(stream) {
    let lastErr = null;
    for (const candidate of MIME_CANDIDATES) {
      try {
        if (typeof MediaRecorder.isTypeSupported === 'function' && !MediaRecorder.isTypeSupported(candidate)) {
          continue;
        }
        return new MediaRecorder(stream, { mimeType: candidate });
      } catch (err) {
        lastErr = err;
      }
    }
    try {
      return new MediaRecorder(stream);
    } catch (err) {
      throw new Error('当前浏览器不支持对视频进行裁剪编码：' + String(((lastErr && lastErr.message) || (err && err.message)) || ''));
    }
  }

  /** 触发一次下载并等待完成 / 中断；resolve {ok, filename} */
  function downloadBlobFile(blob, filename, conflictAction) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const finish = (ok) => {
        try {
          URL.revokeObjectURL(url);
        } catch (err) {
          /* ignore */
        }
        resolve({ ok, filename });
      };
      let downloadId = null;
      try {
        chrome.downloads.download(
          { url, filename, conflictAction: conflictAction || 'uniquify' },
          (id) => {
            if (chrome.runtime.lastError || typeof id !== 'number') {
              finish(false);
              return;
            }
            downloadId = id;
            const onChanged = (delta) => {
              if (!delta || delta.id !== id) return;
              const state = delta.state && delta.state.current;
              if (state === 'complete') {
                chrome.downloads.onChanged.removeListener(onChanged);
                finish(true);
              } else if (state === 'interrupted') {
                chrome.downloads.onChanged.removeListener(onChanged);
                finish(false);
              }
            };
            chrome.downloads.onChanged.addListener(onChanged);
          }
        );
      } catch (err) {
        finish(false);
      }
      // 极端情况下下载完成事件丢失的兜底：别让 Promise 悬挂（主动查询一次）
      setTimeout(() => {
        if (downloadId === null) return;
        try {
          chrome.downloads.search({ id: downloadId }, (items) => {
            const item = items && items[0];
            if (item && item.state === 'complete') finish(true);
            else if (item && item.state === 'interrupted') finish(false);
          });
        } catch (err) {
          /* ignore */
        }
      }, 15000);
    });
  }

  /**
   * 保存提取出的音频文件（与视频同名、仅扩展名不同）。
   * 音频属于「附加产物」：任何失败都只回传原因，绝不影响视频的保存结果。
   * @param {{blob: Blob, mime: string, ext: string} | null} audioResult
   * @param {string} skipReason 未执行录制时的原因说明
   * @param {string} videoFilename 视频文件名（用于推导音频文件名）
   * @returns {Promise<{ok: true, filename: string, mime: string} | {ok: false, error: string}>}
   */
  async function saveAudioFile(audioResult, skipReason, videoFilename) {
    if (!audioResult || !audioResult.blob || !audioResult.blob.size) {
      return { ok: false, error: skipReason || '未能提取到音频数据' };
    }
    try {
      const name = window.YRAudioExport.audioFileName(videoFilename, audioResult.ext);
      const saved = await downloadBlobFile(audioResult.blob, name, 'uniquify');
      if (!saved.ok) return { ok: false, error: '浏览器未能写入音频文件' };
      return { ok: true, filename: saved.filename, mime: audioResult.mime };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  }

  /**
   * 保存识别出的字幕（与视频同名、仅扩展名不同的 .srt 与 .txt）。
   * 字幕属于「附加产物」：任何失败都只回传原因，绝不影响视频的保存结果。
   * @param {{ok: true, segments: Array}|{ok: false, error: string}|null} subtitleResult
   * @param {string} skipReason 未执行识别时的原因说明
   * @param {string} videoFilename 视频文件名（用于推导字幕文件名）
   * @returns {Promise<{ok: true, files: string[], error?: string} | {ok: false, error: string}>}
   *          两个文件部分写入失败时 ok 仍为 true，另用 error 说明哪几个没写成
   */
  async function saveSubtitleFile(subtitleResult, skipReason, videoFilename) {
    const helper = window.YRSubtitleExport;
    if (!helper) return { ok: false, error: '字幕模块未加载' };
    if (!subtitleResult) return { ok: false, error: skipReason || '未能识别到语音内容' };
    if (!subtitleResult.ok) return { ok: false, error: subtitleResult.error || '语音识别失败' };

    const segments = subtitleResult.segments || [];
    if (!segments.length) return { ok: false, error: '未识别到语音内容' };

    // SRT 不写 BOM（部分播放器 / 解析器对 BOM 敏感）；TXT 写 BOM（兼容 Windows 记事本等
    // 工具的 UTF-8 识别，避免中文乱码）。二者内容一致，只是编码前缀策略不同。
    const jobs = [
      { ext: 'srt', text: helper.toSrt(segments), type: 'application/x-subrip', bom: false },
      { ext: 'txt', text: helper.toTxt(segments), type: 'text/plain;charset=utf-8', bom: true },
    ];

    const files = [];
    const failures = [];
    for (const job of jobs) {
      if (!job.text) {
        failures.push('.' + job.ext);
        continue;
      }
      try {
        const blob = new Blob([job.bom ? '\ufeff' : '', job.text], { type: job.type });
        const name = helper.subtitleFileName(videoFilename, job.ext);
        const saved = await downloadBlobFile(blob, name, 'uniquify');
        if (saved.ok) files.push(saved.filename);
        else failures.push('.' + job.ext);
      } catch (err) {
        failures.push('.' + job.ext);
      }
    }

    if (!files.length) return { ok: false, error: '浏览器未能写入字幕文件' };
    if (failures.length) return { ok: true, files, error: failures.join('、') + ' 写入失败' };
    return { ok: true, files };
  }

  /**
   * 把多个「与主播放同起同止」的旁路任务组合成一次调用：最内层只执行一次 runTask。
   * 每条旁路各自起停、各自记录结果，顺序不影响正确性。
   * @param {Array<(next: () => Promise<void>) => Promise<void>>} bypasses
   * @param {() => Promise<void>} runTask
   */
  async function composeBypasses(bypasses, runTask) {
    let inner = runTask;
    for (let i = bypasses.length - 1; i >= 0; i--) {
      const wrap = bypasses[i];
      const next = inner;
      inner = () => wrap(next);
    }
    await inner();
  }

  /**
   * 裁剪导出主函数。
   * opts:
   *   blobUrl   原视频 objectURL
   *   start/end 保留区间（秒）
   *   filename  基础文件名（不含扩展名，来自编辑器底部输入框）；
   *             扩展名由本内核按实际封装格式补全（MP4 / WebM）
   *   originalName 原视频文件名（含扩展名）；仅当补全后的保存名与它完全一致
   *                且封装为 MP4 时才覆盖，否则另存新名（避免误覆盖同名旧文件）
   *   audioContext 由调用方在用户手势内同步创建（规避自动播放策略）；可省略
   *   exportAudio 是否同时把选区音轨提取为独立音频文件（默认 false）
   *   exportSubtitle 是否同时生成 TXT / SRT 字幕（默认 false）
   *   subtitleLang 字幕识别语言（仅 exportSubtitle 为真时使用）
   *   onProgress(ratio) 0..1
   * resolve: { ok, mime, savedFilename, overwritten, audio, subtitle, silent }
   *        | { ok:false, error }
   *          audio / subtitle 仅在对应开关为真时给出：
   *          audio    {ok:true,filename,mime} | {ok:false,error}
   *          subtitle {ok:true,files:[...],error?} | {ok:false,error}
   *          silent 为真表示浏览器拦截了带声播放，本次为无声导出
   */
  async function exportClip(opts) {
    const blobUrl = opts.blobUrl;
    const startRaw = Number(opts.start) || 0;
    const endRaw = Number(opts.end) || 0;
    const filename = String(opts.filename || '').trim() || defaultVideoName();
    const originalName = String(opts.originalName || '');
    const wantAudio = !!opts.exportAudio;
    const wantSubtitle = !!opts.exportSubtitle;
    const subtitleLang = String(opts.subtitleLang || '');
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

    const video = document.createElement('video');
    // 关键：这里**不能**静音。媒体元素的 muted（以及 volume）会作用到
    // MediaElementAudioSourceNode 的输出上，一旦静音，取出的音轨就是全静音，
    // 成片 MP4 与同时保存的 MP3 都会没有声音。
    // 而 createMediaElementSource 之后，元素的声音已不再送往扬声器（只走
    // Web Audio 图），因此不静音也不会外放，无需再做额外处理。
    video.playsInline = true;
    video.preload = 'auto';
    video.src = blobUrl;
    video.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    document.body.appendChild(video);

    const cleanup = () => {
      try {
        video.pause();
      } catch (err) {
        /* ignore */
      }
      try {
        video.removeAttribute('src');
        video.load();
      } catch (err) {
        /* ignore */
      }
      if (video.parentNode) video.parentNode.removeChild(video);
    };

    let recorder = null;
    let finalStream = null;
    let videoTrack = null;
    let audioContext = null;
    let raf = 0;
    /** 是否因自动播放策略被迫退化为静音播放（此时导出结果无声，需如实告知） */
    let playbackMuted = false;
    /** 勾选「同时保存音频」时的提取结果 / 未提取的原因（见下方 playAndRecord） */
    let audioResult = null;
    let audioSkipReason = '';
    /** 勾选「生成 TXT / SRT 字幕」时的识别结果 / 未生成的原因（见下方 playAndRecord） */
    let subtitleResult = null;
    let subtitleSkipReason = '';

    /** 释放本次导出占用的全部媒体资源（轨道 / 音频上下文 / 隐藏 video） */
    const releaseMedia = () => {
      try {
        if (finalStream) {
          for (const track of finalStream.getTracks()) track.stop();
        }
      } catch (err) {
        /* ignore */
      }
      if (audioContext) {
        try {
          audioContext.close();
        } catch (err) {
          /* ignore */
        }
        audioContext = null;
      }
      cleanup();
    };

    try {
      await waitEvent(video, 'loadedmetadata', 12000, '视频加载失败（无法读取元数据）');
      await waitUntil(
        () => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.duration > 0,
        12000,
        '视频解码超时'
      );

      const duration = video.duration;
      const start = clamp(startRaw, 0, duration);
      const end = clamp(endRaw, start + 0.05, duration);
      if (end - start < 0.05) throw new Error('保留区间过短，无法导出。');

      // 音频图（若调用方在用户手势内创建好了 AudioContext，则直接复用）
      audioContext = opts.audioContext || null;
      if (!audioContext) {
        const Ctor = window.AudioContext || window['webkitAudioContext'];
        audioContext = Ctor ? new Ctor() : null;
      }
      let audioTrack = null;
      let srcNode = null;
      let dst = null;
      if (audioContext) {
        try {
          srcNode = audioContext.createMediaElementSource(video);
          dst = audioContext.createMediaStreamDestination();
          srcNode.connect(dst);
          const audioTracks = dst.stream.getAudioTracks();
          if (audioTracks.length) audioTrack = audioTracks[0];
          if (audioContext.state === 'suspended') {
            try {
              await audioContext.resume();
            } catch (err) {
              /* 自动播放策略兜底失败：仅丢失声音轨仍可导出画面 */
            }
          }
        } catch (err) {
          audioTrack = null;
        }
      }

      // 画布取偶数尺寸（编码要求），保持原分辨率
      const cw = Math.max(2, Math.round((video.videoWidth || 2) / 2) * 2);
      const ch = Math.max(2, Math.round((video.videoHeight || 2) / 2) * 2);
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d', { alpha: false });

      const canvasStream = canvas.captureStream(TARGET_FPS);
      videoTrack = canvasStream.getVideoTracks()[0];

      finalStream = new MediaStream();
      finalStream.addTrack(videoTrack);
      if (audioTrack) finalStream.addTrack(audioTrack);

      recorder = createRecorder(finalStream);
      const mime = recorder.mimeType || 'video/mp4';
      const chunks = [];

      recorder.ondataavailable = (ev) => {
        if (ev && ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      // 先 seek 到选区起点，再开始录制与播放
      if (start > 0.02) {
        video.currentTime = start;
        await waitEvent(video, 'seeked', 8000, '定位到裁剪起点超时');
      }
      await waitUntil(() => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA, 8000);

      const recorderStopped = new Promise((resolve) => {
        recorder.onstop = () => resolve();
      });

      const total = Math.max(0.001, end - start);
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (raf) cancelAnimationFrame(raf);
        try {
          video.pause();
        } catch (err) {
          /* ignore */
        }
        try {
          if (recorder && recorder.state !== 'inactive') recorder.stop();
        } catch (err) {
          /* ignore */
        }
      };

      const drawTick = () => {
        if (finished) return;
        const t = video.currentTime;
        if (!video.paused && t >= end - 0.001) {
          onProgress(1);
          finish();
          return;
        }
        if (!video.paused && t >= start) {
          try {
            ctx.drawImage(video, 0, 0, cw, ch);
          } catch (err) {
            /* drawImage 偶发失败：下一帧再试 */
          }
          onProgress(Math.min(1, Math.max(0, (t - start) / total)));
        }
        raf = requestAnimationFrame(drawTick);
      };

      /** 一次播放同时完成两件事：录画面（主录制）+（可选）把原声录成独立音频文件 */
      const playAndRecord = async () => {
        recorder.start(1000); // 每秒落片，与离屏录制策略一致
        try {
          await video.play(); // 由用户点击「保存」触发，带声播放通常已被允许
        } catch (err) {
          // 极端情况下自动播放策略仍拦截带声播放：退化为静音播放，
          // 保证画面导出成功（代价是本次无声，由调用方如实提示）。
          playbackMuted = true;
          video.muted = true;
          await video.play();
        }
        raf = requestAnimationFrame(drawTick);
        await recorderStopped;
      };

      // 音频提取与字幕识别都搭同一次播放的顺风车（不额外播放一遍）：二者复用导出
      // 内核已取出的同一条 audioTrack，各自与主录制同时起停，再由 composeBypasses
      // 组合起来 —— playAndRecord（起播 + 主录制）恰好且只执行一次。
      // 两条旁路都是「尽力而为」：任一环节出问题只影响自己的产物，
      // 播放与主录制仍会正常走完（视频保存结果不受影响）。
      const audioHelper = window.YRAudioExport;
      const subtitleHelper = window.YRSubtitleExport;
      const bypasses = [];

      if (wantAudio) {
        if (!audioHelper) audioSkipReason = '音频提取模块未加载';
        else if (!audioTrack) audioSkipReason = '原视频没有可用音轨';
        else if (!audioHelper.pickFormat()) audioSkipReason = '当前浏览器没有可用的音频编码器';
        else {
          bypasses.push((next) =>
            audioHelper.recordAudio(audioTrack, next, audioContext).then((result) => {
              audioResult = result;
              if (!result) audioSkipReason = '音频提取失败（未能编码出音频数据）';
            })
          );
        }
      }

      if (wantSubtitle) {
        if (!subtitleHelper) subtitleSkipReason = '字幕模块未加载';
        else if (!audioTrack) subtitleSkipReason = '原视频没有可用音轨';
        else if (!subtitleHelper.probe().ok) subtitleSkipReason = subtitleHelper.probe().reason;
        else {
          bypasses.push((next) =>
            subtitleHelper.captureSpeech(audioTrack, next, subtitleLang).then((result) => {
              subtitleResult = result;
            })
          );
        }
      }

      await composeBypasses(bypasses, playAndRecord);

      // 一旦退化为静音播放，音轨必然是静音：直接丢弃音频与字幕产物并说明原因，
      // 避免交付一个「有文件却没声音」的 MP3，或一份凭静音识别出来的假字幕。
      if (playbackMuted) {
        audioResult = null;
        audioSkipReason = '浏览器自动播放策略拦截了带声播放';
        if (wantSubtitle) {
          subtitleResult = null;
          subtitleSkipReason = '浏览器自动播放策略拦截了带声播放';
        }
      }

      try {
        if (raf) cancelAnimationFrame(raf);
      } catch (err) {
        /* ignore */
      }

      const blob = new Blob(chunks, { type: mime });
      if (!blob || !blob.size) throw new Error('裁剪结果为空，导出失败。');

      // 保存名 = 基础名 + 实际封装扩展名；仅当与原名完全一致且为 MP4 时覆盖原文件，
      // 否则另存新名（既避免格式回退产生伪扩展名，也避免误覆盖同名旧文件）。
      const isMp4 = /video\/mp4/i.test(mime);
      const ext = isMp4 ? 'mp4' : 'webm';
      // 防御性剥离：调用方若误把扩展名带进来，也不至于出现 a.mp4.mp4
      const stem =
        filename
          .replace(/\.(mp4|webm|mov|mkv|m4v|avi|mp3|m4a|wav|ogg|weba|aac|flac)$/i, '')
          .trim() || defaultVideoName();
      const saveName = stem + '.' + ext;
      const conflictAction = isMp4 && originalName && saveName === originalName ? 'overwrite' : 'uniquify';

      const saved = await downloadBlobFile(blob, saveName, conflictAction);
      releaseMedia();
      if (!saved.ok) throw new Error('保存失败：浏览器未能写入文件（可能被占用，请重试或手动另存）。');

      // 音频 / 字幕各另存一份（与视频同名、不同扩展名）；下载完成、资源释放后再落盘
      const audio = wantAudio ? await saveAudioFile(audioResult, audioSkipReason, saveName) : null;
      const subtitle = wantSubtitle ? await saveSubtitleFile(subtitleResult, subtitleSkipReason, saveName) : null;

      return {
        ok: true,
        mime,
        savedFilename: saved.filename,
        overwritten: conflictAction === 'overwrite',
        audio,
        subtitle,
        silent: playbackMuted,
      };
    } catch (err) {
      try {
        if (raf) cancelAnimationFrame(raf);
      } catch (e) {
        /* ignore */
      }
      try {
        if (recorder && recorder.state !== 'inactive') recorder.stop();
      } catch (e) {
        /* ignore */
      }
      releaseMedia();
      return { ok: false, error: String((err && err.message) || err) };
    }
  }

  return { exportClip, MIME_CANDIDATES };
})();
