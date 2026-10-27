/**
 * pending-audio.js —— 「录制完成后裁剪」待处理音频的暂存（阶段十五）
 *
 * 为什么需要它：与视频（shared/pending-video.js）完全同源的问题 ——
 * 录制结果的 Blob 属于离屏文档的内存，离屏在会话结束后会被回收；而裁剪页面是一个
 * 独立的新标签页，打开时机不可控。浏览器又不允许扩展读取已下载到磁盘的文件内容
 * （chrome.downloads 只暴露元数据），消息通道也只传递 JSON 化数据（Blob 无法可靠
 * 跨上下文传输）。
 *
 * 因此这里同样用 **OPFS（Origin Private File System，扩展自身 origin 的私有文件
 * 系统）** 作为「刚保存的音频 → 声音裁剪页面」的中间载体：
 * - 同扩展的所有上下文（offscreen / 裁剪页面 / 弹窗）同源共享；
 * - 无需新增任何权限（标准 Web API）；
 * - 不依赖任何常驻上下文的内存，离屏 / Service Worker 何时回收都不影响；
 * - 通过 chrome.storage.session 附带一条纯 JSON 元信息（文件名 / 格式 / 是否覆盖原文件）。
 *
 * 上下文边界：本模块只在扩展自身页面（offscreen / audio-trim / popup）加载，
 * 不属于 content script，不涉及任何录制画面，不影响既有架构边界检查。
 *
 * 对外暴露 window.YRPendingAudio = { save / load / clear }。
 */
window.YRPendingAudio = (() => {
  'use strict';

  /** OPFS 内固定文件名（同一时刻只维护「最近一次保存」的待裁剪音频） */
  const FILE_NAME = 'yr-pending-audio.bin';
  /** chrome.storage.session 中保存的元信息键（filename / mime / format / overwrite） */
  const META_KEY = 'yrPendingAudio';

  /** 当前上下文是否可用 OPFS */
  function hasOpfs() {
    return (
      typeof navigator !== 'undefined' &&
      !!navigator.storage &&
      typeof navigator.storage.getDirectory === 'function'
    );
  }

  /**
   * 保存一段「待裁剪」音频。写成功返回 true；任一环节失败返回 false
   * （调用方按 false 处理 = 本次不打开裁剪页，行为与旧版本一致）。
   *
   * @param {Blob} blob 音频数据
   * @param {object} [meta] { filename, mime, format, durationMs, overwrite }
   * @returns {Promise<boolean>}
   */
  async function save(blob, meta) {
    if (!blob || !blob.size) return false;
    try {
      if (!hasOpfs()) return false;
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(FILE_NAME, { create: true });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();

      const record = Object.assign({}, meta || {}, {
        size: blob.size,
        mime: (meta && meta.mime) || blob.type || 'audio/mpeg',
        savedAt: Date.now(),
      });
      if (chrome.storage && chrome.storage.session) {
        await chrome.storage.session.set({ [META_KEY]: record });
      }
      return true;
    } catch (err) {
      console.warn('[YR-pending-audio] save 失败：', err);
      return false;
    }
  }

  /** 读取最近一次保存的待裁剪音频。没有（或已清理）返回 null。 */
  async function load() {
    try {
      if (!hasOpfs()) return null;
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(FILE_NAME); // 文件不存在会抛错 → 走 catch
      const file = await handle.getFile();
      if (!file || !file.size) return null;
      let meta = null;
      if (chrome.storage && chrome.storage.session) {
        const data = await chrome.storage.session.get(META_KEY);
        meta = (data && data[META_KEY]) || null;
      }
      return { blob: file, meta };
    } catch (err) {
      return null;
    }
  }

  /** 清理待裁剪音频（幂等；下一次录制保存时会自动覆盖，无需主动清理）。 */
  async function clear() {
    try {
      if (hasOpfs()) {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(FILE_NAME, { recursive: true });
      }
    } catch (err) {
      /* 文件不存在等：忽略 */
    }
    try {
      if (chrome.storage && chrome.storage.session) {
        await chrome.storage.session.remove(META_KEY);
      }
    } catch (err) {
      /* ignore */
    }
  }

  /** 是否已有待裁剪音频（弹窗据此显示「打开声音裁剪」入口，不读文件内容） */
  async function peek() {
    try {
      if (!chrome.storage || !chrome.storage.session) return null;
      const data = await chrome.storage.session.get(META_KEY);
      return (data && data[META_KEY]) || null;
    } catch (err) {
      return null;
    }
  }

  return { save, load, clear, peek };
})();
