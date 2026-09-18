/**
 * subtitle-export.js —— 用「本机端上语音识别」把所选区间转成 TXT / SRT 字幕（阶段十四）
 *
 * 【要解决的问题】
 * 保存剪辑后的 MP4（以及可选的 MP3）时，用户往往还想要一份字幕：既能直接阅读，
 * 也能挂进播放器。编辑窗口底部勾选「生成 TXT / SRT 字幕」即可。
 *
 * 【为什么是「端上识别」而不是云端识别】
 * 本项目不声明任何 host_permissions、不发任何网络请求（见 README「权限说明」）。
 * Chrome 的 Web Speech API 默认走服务端识别（音频会上传到 Web 服务），因此这里
 * **强制** `recognition.processLocally = true`：识别全程在本机完成，音频不出本机，
 * 语言包下载完成后可离线使用。若本机不具备端上识别能力，本模块会如实报告不可用，
 * **绝不偷偷回退到云端识别**。
 *
 * 【音频从哪来：复用导出内核已取出的音轨】
 * 导出内核（exporter.js）为了重编码画面本来就要把选区实时播放一遍，并在 Web Audio
 * 图上用 MediaStreamDestination 取出了音频轨。本模块直接消费这条音轨
 * （`recognition.start(audioTrack)`），与主录制**同起同止** —— 不额外播放一遍、
 * 不额外等待、也不需要把整段音频解码成 PCM 进内存（长视频那样做会爆内存）。
 *
 * 【为什么时间轴是「近似值」】
 * Web Speech API 的结果事件**不携带任何音频时间戳**，只有「这句话现在是最终结果」。
 * 因此片段时间轴只能用「该结果首次出现的墙钟时刻 → 最终确定时刻」来近似，
 * 并在缺少起点时用「字数 × 语速」兜底估算。它足以支撑一份可读的 SRT，
 * 但不适合做逐字精确对齐（那是 Whisper 之类离线模型的能力，本项目不引入）。
 *
 * 【失败语义（字幕只是附加产物）】
 * 与「同时保存音频」完全一致：本模块**尽力而为**，通路不可用 / 未识别到内容一律
 * 返回 {ok:false, error}，`runTask`（播放 + 主录制）必定且只执行一次；只有 `runTask`
 * 自身抛错时才向上抛。字幕失败绝不影响视频的保存结果。
 *
 * 对外暴露 window.YRSubtitleExport。
 */
window.YRSubtitleExport = (() => {
  'use strict';

  // ===================== 常量 =====================

  /** 「生成 TXT / SRT 字幕」偏好在 storage.sync 中的键名与默认值（默认不勾选） */
  const PREF_KEY = 'yrSaveSubtitle';
  const PREF_DEFAULT = false;

  /** 字幕识别语言偏好在 storage.sync 中的键名（缺省时按浏览器界面语言推断） */
  const LANG_PREF_KEY = 'yrSubtitleLang';

  /** 可选识别语言：决定需要下载哪一个端上语言包（语言包由 Chrome 提供） */
  const LANGS = [
    { id: 'zh-CN', label: '中文（普通话）' },
    { id: 'zh-TW', label: '中文（台灣）' },
    { id: 'en-US', label: 'English (US)' },
    { id: 'ja-JP', label: '日本語' },
    { id: 'ko-KR', label: '한국어' },
  ];
  const FALLBACK_LANG = 'zh-CN';

  /**
   * 语言包查询 / 安装使用的选项 —— 必须与识别**实际使用的选项**完全一致。
   *
   * 【为什么这里刻意不带 quality】
   * MDN 的 `available()` / `install()` 接受可选的 `quality`（command | dictation |
   * conversation），但 `SpeechRecognition` **实例本身没有任何 quality 开关**：
   * `start()` 只会按默认档（command）去取语言包。若在这里用 `'dictation'` 查询 /
   * 安装，就会出现「语言包显示已就绪、勾选项也勾上了，而 start() 真正需要的默认档
   * 模型并未安装」的错配 —— 识别随即以 language-not-supported 失败，结果是一个
   * .srt / .txt 都产不出来（详见 DESIGN 4.10.3）。
   * 因此这里一律不带 quality：`available` 成立 ⟺ `start()` 能跑起来。
   */
  function recognitionOptions(lang) {
    return { langs: [lang], processLocally: true };
  }

  /** 等识别服务真正开始采集音轨的上限：等不到就照常起播，宁可漏掉开头也不卡住导出 */
  const AUDIO_READY_TIMEOUT_MS = 1500;

  /** 停止采集后等待尾部「最终结果」到达的上限（识别服务可能滞后于播放） */
  const FLUSH_TIMEOUT_MS = 8000;

  /** `continuous` 仍在静音段自行结束后，自动续接识别服务的间隔与次数上限 */
  const RESTART_DELAY_MS = 300;
  const MAX_RESTARTS = 1000;

  /** 单条字幕片段的最短 / 最长时长（秒）：兜底估算与相邻片段去重叠都用它 */
  const MIN_SEGMENT_SEC = 0.4;
  const MAX_SEGMENT_SEC = 30;

  /** 语速估算参数：汉字约 4.5 字/秒、拉丁词约 2.8 词/秒 */
  const CJK_CHARS_PER_SEC = 4.5;
  const WORDS_PER_SEC = 2.8;

  /** CJK 字符范围（日文假名 / 汉字扩展 / 汉字 / 兼容汉字 / 谚文音节） */
  const CJK_RANGE = '\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uac00-\\ud7af';
  const CJK_ANY_RE = new RegExp('[' + CJK_RANGE + ']');
  const CJK_ALL_RE = new RegExp('[' + CJK_RANGE + ']', 'g');
  const CJK_JOIN_SPACE_RE = new RegExp('([' + CJK_RANGE + '])\\s+(?=[' + CJK_RANGE + '])', 'g');
  const LATIN_WORD_RE = /[A-Za-z0-9'’\-]+/g;

  /** 识别错误码 → 面向用户的中文原因（未收录的按原码显示） */
  const ERROR_TEXT = {
    'not-allowed': '浏览器未授予语音识别权限',
    'service-not-allowed': '浏览器拒绝了语音识别服务',
    'language-not-supported': '所选语言的端上识别包无法实际运行（Chrome 已知缺陷：语言包可能显示已就绪，但端上识别目前仅对 en-US 真正可用；可切换语言重试）',
    'audio-capture': '无法从音轨采集音频',
    network: '识别服务要求联网（端上模式不应发生）',
    'bad-grammar': '识别语法配置错误',
    'too-many-restarts': '识别服务反复中断，已放弃继续识别',
  };

  /** 判定为「致命」、不再自动续接的错误码：续接也只会继续失败 */
  const FATAL_ERRORS = [
    'not-allowed',
    'service-not-allowed',
    'language-not-supported',
    'audio-capture',
    'network',
  ];

  /** 运行期才确定原因的错误码（如 start() 抛出的具体异常），由采集会话写入 */
  const ERROR_TEXT_EXTRA = {};

  /** 缓存能力探测结果（同一页面生命周期内探测器能力不会变化） */
  let cachedProbe;

  // ===================== 通用工具 =====================

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  function message(err) {
    return String((err && err.message) || err || '未知错误');
  }

  /**
   * 字幕链路的本地诊断日志（只会打到编辑窗口自己的 DevTools 控制台，不涉及任何网络）。
   * 字幕是「跑完一整轮导出才知道成不成」的旁路产物，没有日志时「一个文件都没产出」只能靠猜；
   * 这里只记录语言、轮次、错误码与片段条数/时长，不记录识别出的文字内容。
   */
  function slog(...args) {
    try {
      if (typeof console !== 'undefined' && console.log) console.log('[YR-Subtitle]', ...args);
    } catch (err) {
      /* ignore */
    }
  }

  /** 可手动 resolve 的 Promise（用于「等识别服务就绪」这类一次性信号） */
  function deferred() {
    const box = { promise: null, resolve: null };
    box.promise = new Promise((resolve) => {
      box.resolve = resolve;
    });
    return box;
  }

  /** 取 SpeechRecognition 构造器（端上识别无需处理厂商前缀，这里仍兼容 webkit 前缀） */
  function getCtor() {
    try {
      return (typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition)) || null;
    } catch (err) {
      return null;
    }
  }

  // ===================== 能力探测 / 语言包 =====================

  /**
   * 端上识别是否可用。三者缺一即不可用：
   *  - `SpeechRecognition` 构造器
   *  - 实例属性 `processLocally`（强制本机识别，音频不上传）
   *  - 静态方法 `available()` / `install()`（语言包查询与安装）
   * @returns {{ok: boolean, reason: string}}
   */
  function probe() {
    if (cachedProbe) return cachedProbe;
    cachedProbe = (() => {
      try {
        const Ctor = getCtor();
        if (!Ctor) return { ok: false, reason: '当前浏览器不提供语音识别接口' };
        if (!('processLocally' in Ctor.prototype)) {
          return { ok: false, reason: '当前浏览器不支持端上（本机）语音识别，请升级 Chrome' };
        }
        if (typeof Ctor.available !== 'function' || typeof Ctor.install !== 'function') {
          return { ok: false, reason: '当前浏览器不支持端上识别语言包查询与安装，请升级 Chrome' };
        }
        return { ok: true, reason: '' };
      } catch (err) {
        return { ok: false, reason: '语音识别能力探测失败：' + message(err) };
      }
    })();
    return cachedProbe;
  }

  /**
   * 语言在候选列表中的展示名（不在列表内则原样返回语言码）。
   * @param {string} lang
   */
  function langLabel(lang) {
    const hit = LANGS.find((item) => item.id === lang);
    return hit ? hit.label : String(lang || '');
  }

  /** 语言码是否在本模块支持范围内 */
  function isSupportedLang(lang) {
    return LANGS.some((item) => item.id === lang);
  }

  /**
   * 按浏览器界面语言推断默认识别语言（精确匹配 → 主语言匹配 → 兜底中文）。
   * 目标站点以中文内容为主，因此兜底选 zh-CN 而不是 en-US。
   */
  function pickDefaultLang() {
    const wanted = String((typeof navigator !== 'undefined' && navigator.language) || '').toLowerCase();
    if (wanted) {
      const exact = LANGS.find((item) => item.id.toLowerCase() === wanted);
      if (exact) return exact.id;
      const head = wanted.split('-')[0];
      const near = LANGS.find((item) => item.id.toLowerCase().split('-')[0] === head);
      if (near) return near.id;
    }
    return FALLBACK_LANG;
  }

  /**
   * 用「识别实际会用到的那组选项」查询语言包状态
   * （非字符串返回值一律按 'unavailable' 处理，由调用方决定下一步）。
   */
  async function queryAvailability(Ctor, lang) {
    const result = await Ctor.available(recognitionOptions(lang));
    return typeof result === 'string' ? result : 'unavailable';
  }

  /**
   * 查询某个语言的端上语言包状态。
   * @param {string} lang 语言码（如 'zh-CN'）
   * @returns {Promise<{state: 'available'|'downloadable'|'downloading'|'unavailable'|'unsupported'|'error',
   *                    error?: string}>}
   *          available = 已装好、start() 可直接用；downloadable / downloading = 需要（或正在）下载；
   *          unavailable = 本机没有该语言的端上模型；unsupported = 浏览器不支持；
   *          error = 查询本身失败
   */
  async function checkLang(lang) {
    const probed = probe();
    if (!probed.ok) return { state: 'unsupported', error: probed.reason };
    if (!isSupportedLang(lang)) return { state: 'unavailable', error: '不在支持的语言列表内' };
    try {
      return { state: await queryAvailability(getCtor(), lang) };
    } catch (err) {
      return { state: 'error', error: message(err) };
    }
  }

  /**
   * 下载并安装指定语言的端上语言包。
   *
   * `install()` 没有进度回调，且官方文档对它的选项与返回值描述不一致（文档说选项
   * 只接受 `langs`，示例却传了 `processLocally`）。因此这里：
   * 1) 用与识别对象完全一致的选项安装一次（即 recognitionOptions，不带 quality）；
   * 2) **一律以安装后重新查询 `available()` 为唯一事实来源**，不信任返回值。
   * @param {string} lang
   * @returns {Promise<{ok: boolean, state?: string, error?: string}>}
   */
  async function installLang(lang) {
    const probed = probe();
    if (!probed.ok) return { ok: false, error: probed.reason };
    try {
      await getCtor().install(recognitionOptions(lang));
    } catch (err) {
      return { ok: false, error: message(err) };
    }
    const after = await checkLang(lang);
    if (after.state === 'available') return { ok: true, state: after.state };
    return { ok: false, error: after.error || '安装后仍检测不到可用的语言包' };
  }

  /**
   * Chrome 管理端上识别语言包的设置页（无障碍功能 → 实时字幕 → 管理语言）。
   *
   * 【为什么需要暴露它：本模块无法删除语言包】
   * 端上识别能力的接口是**只增不减**的：静态方法只有 `available()`（查询）与
   * `install()`（下载安装），既没有卸载 / 删除语言包的方法，也没有查询已安装列表
   * 或取消下载的接口（见 Web Speech API 的 on-device-speech-recognition explainer）。
   * 因此「先删掉再用干净的语言包重装」这一步只能由用户交回 Chrome 自己完成；
   * 本模块能做的是「重新请求安装 + 重新验证」（reinstallLang），并如实说明这一边界，
   * 绝不伪造一个删不掉任何东西的「删除」按钮。
   */
  const PACK_SETTINGS_URL = 'chrome://settings/accessibility';

  // ===================== 「真启动」验证 =====================

  /** 真启动验证的上限：端上识别正常应在该时限内进入 onaudiostart（实测通常远快于此） */
  const START_PROBE_TIMEOUT_MS = 2000;

  /** 缓存真启动验证结果（同一页面生命周期内按语言缓存，避免每次保存都重复验证） */
  let cachedStartCheck = null;

  /**
   * 「真启动」验证：available() 在部分 Chrome 版本上**不可靠**。
   *
   * 实测（Chrome 151 前后）：zh-CN 等非英文语言的端上语言包 install() 成功、
   * available() 也返回 available，但 start() 实际起不来 —— 要么以
   * language-not-supported 报错收场，要么不触发任何事件直接结束。
   * 端上识别目前只有 en-US 能真正离线运行（Chrome 已知缺陷，见 DESIGN 4.10.7）。
   *
   * 因此「available 成立 ⟺ start() 能跑起来」这个等式已经不成立，只能**实际
   * start() 一次**来验证：用一条本机合成的**静音音轨**启动识别（不外放、不占
   * 麦克风、不产生任何网络请求），以「能否进入 onaudiostart」为唯一事实来源。
   *
   * @param {string} lang 语言码
   * @returns {Promise<{ok: boolean, reason: string}>}
   */
  async function verifyStart(lang) {
    const speechLang = isSupportedLang(lang) ? lang : pickDefaultLang();
    if (cachedStartCheck && cachedStartCheck.lang === speechLang) return cachedStartCheck;

    const result = await (async () => {
      const probed = probe();
      if (!probed.ok) return { ok: false, reason: probed.reason };

      // 构造本机静音音轨（MediaStreamDestination 本身不输出任何声音）
      const Ctor = getCtor();
      const AudioCtor = window.AudioContext || window['webkitAudioContext'];
      if (!AudioCtor) return { ok: false, reason: '当前环境无法构造验证用音轨' };
      let ctx = null;
      let track = null;
      try {
        ctx = new AudioCtor();
        if (ctx.state === 'suspended') {
          try { await ctx.resume(); } catch (err) { /* 验证不依赖音频真实流动 */ }
        }
        track = ctx.createMediaStreamDestination().stream.getAudioTracks()[0];
      } catch (err) {
        return { ok: false, reason: '无法构造验证用音轨：' + message(err) };
      }

      const outcome = await new Promise((resolve) => {
        let settled = false;
        const recognition = new Ctor();
        recognition.processLocally = true; // 与 captureSpeech 完全一致的配置
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.maxAlternatives = 1;
        recognition.lang = speechLang;
        const settle = (value) => {
          if (settled) return;
          settled = true;
          try { recognition.onend = null; recognition.onerror = null; recognition.onaudiostart = null; } catch (err) { /* ignore */ }
          try { recognition.abort(); } catch (err) { /* ignore */ }
          resolve(value);
        };
        recognition.onaudiostart = () => settle({ ok: true, reason: '' });
        recognition.onerror = (ev) => {
          const code = String((ev && ev.error) || 'unknown');
          // no-speech（静音轨上没有语音）说明服务已正常采集启动，视为通过
          if (code === 'no-speech') settle({ ok: true, reason: '' });
          else settle({ ok: false, reason: describeError(code) });
        };
        recognition.onend = () => settle({ ok: false, reason: '端上识别服务在启动阶段即自行结束' });
        try {
          recognition.start(track);
        } catch (err) {
          settle({ ok: false, reason: '无法从音轨启动语音识别：' + message(err) });
        }
        setTimeout(() => settle({ ok: false, reason: '端上识别未能在限时内启动（' + Math.round(START_PROBE_TIMEOUT_MS / 1000) + ' 秒，语言包可能实际不可用）' }), START_PROBE_TIMEOUT_MS);
      });

      try { if (ctx) await ctx.close(); } catch (err) { /* ignore */ }
      return outcome;
    })();

    cachedStartCheck = { lang: speechLang, ok: result.ok, reason: result.reason };
    slog('真启动验证：lang=' + speechLang + ' → ' + (result.ok ? '通过' : '失败（' + result.reason + '）'));
    return result;
  }

  /**
   * 丢弃「真启动」验证缓存。
   *
   * 验证结果按语言缓存于页面生命周期内（避免每次保存都重复验证），但以下情形会让缓存
   * 过期：用户在 Chrome 侧删除了语言包、重新下载了语言包、或刚才那一次验证本身受环境
   * 抖动影响（例如模型冷启动超时）。不丢弃的话，同一次页面生命周期内后续校验会继续沿用
   * 旧结论 —— 用户「重装了语言包却仍然被判定不可用」正是这样来的。
   */
  function forgetStartCheck() {
    cachedStartCheck = null;
  }

  /**
   * 重新下载语言包并重新做一次「真启动」验证（对应界面的「重装语言包」）。
   *
   * 【与 installLang 的区别】`installLang` 的结论来自 Chrome 报告的 `available()`；
   * 本函数在安装之后**必定**再跑一次真启动验证（并先丢弃旧缓存），因此它回答的是
   * 「这门语言现在能不能真正跑起来」，而不是「Chrome 说它已就绪」。
   *
   * 【它不是什么】Chrome 没有删除语言包的接口（见 PACK_SETTINGS_URL），所以这里是
   * 「重新请求安装」，**不等于「先删再装」**。若语言包本体已损坏，需要用户先按界面给出的
   * 入口在 Chrome 侧移除，再回到这里重装。
   *
   * @param {string} lang 语言码
   * @returns {Promise<{ok: boolean, state?: string, error?: string}>}
   */
  async function reinstallLang(lang) {
    const probed = probe();
    if (!probed.ok) return { ok: false, error: probed.reason };
    if (!isSupportedLang(lang)) return { ok: false, error: '不在支持的语言列表内' };
    forgetStartCheck();
    const installed = await installLang(lang);
    if (!installed.ok) return { ok: false, error: installed.error || '重新下载语言包失败' };
    const started = await verifyStart(lang);
    if (started.ok) return { ok: true, state: installed.state };
    return { ok: false, error: started.reason || '重装后仍无法启动端上识别' };
  }

  // ===================== 偏好读写 =====================

  function readBoolean(key, fallback) {
    return new Promise((resolve) => {
      try {
        if (!chrome || !chrome.storage || !chrome.storage.sync) {
          resolve(fallback);
          return;
        }
        chrome.storage.sync.get(key, (data) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve(fallback);
            return;
          }
          const value = data ? data[key] : undefined;
          resolve(typeof value === 'boolean' ? value : fallback);
        });
      } catch (err) {
        resolve(fallback);
      }
    });
  }

  function writeValue(key, value) {
    return new Promise((resolve) => {
      try {
        if (!chrome || !chrome.storage || !chrome.storage.sync) {
          resolve();
          return;
        }
        chrome.storage.sync.set({ [key]: value }, () => resolve());
      } catch (err) {
        resolve();
      }
    });
  }

  /** 读取「生成字幕」偏好（缺失 / 非法一律回退默认值 false） */
  function readPref() {
    return readBoolean(PREF_KEY, PREF_DEFAULT);
  }

  /** 写入「生成字幕」偏好 */
  function writePref(enabled) {
    return writeValue(PREF_KEY, !!enabled);
  }

  /** 读取识别语言偏好（非法值回退为按浏览器语言推断） */
  async function readLangPref() {
    const fallback = pickDefaultLang();
    return new Promise((resolve) => {
      try {
        if (!chrome || !chrome.storage || !chrome.storage.sync) {
          resolve(fallback);
          return;
        }
        chrome.storage.sync.get(LANG_PREF_KEY, (data) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve(fallback);
            return;
          }
          const value = data ? data[LANG_PREF_KEY] : undefined;
          resolve(typeof value === 'string' && isSupportedLang(value) ? value : fallback);
        });
      } catch (err) {
        resolve(fallback);
      }
    });
  }

  /** 写入识别语言偏好 */
  function writeLangPref(lang) {
    return writeValue(LANG_PREF_KEY, isSupportedLang(lang) ? lang : pickDefaultLang());
  }

  // ===================== 文本整理与时间轴 =====================

  /**
   * 归一化识别文本：折叠空白，并去掉夹在两个 CJK 字符之间的空格
   * （部分实现会在汉字之间插空格，读起来很怪）。
   */
  function normalizeText(raw) {
    let text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    if (text && CJK_ANY_RE.test(text)) text = text.replace(CJK_JOIN_SPACE_RE, '$1');
    return text;
  }

  /** 依据文本长度粗略估算说话时长（仅在拿不到更可靠起点时兜底） */
  function estimateDuration(text) {
    const cjk = (text.match(CJK_ALL_RE) || []).length;
    const words = (text.replace(CJK_ALL_RE, ' ').match(LATIN_WORD_RE) || []).length;
    const sec = cjk / CJK_CHARS_PER_SEC + words / WORDS_PER_SEC;
    return clamp(sec, MIN_SEGMENT_SEC, MAX_SEGMENT_SEC);
  }

  // ===================== 采集会话 =====================

  /**
   * 与主录制同起同止地采集语音识别结果。
   *
   * 语义为**尽力而为**：任何「识别环节」的问题都只体现在返回值里，绝不会让调用方
   * 少播一次 —— `runTask` 必定且只执行一次；只有 `runTask` 自身失败才向上抛错。
   *
   * @param {MediaStreamTrack} audioTrack 原片音轨（导出内核的 MediaStreamDestination 取出）
   * @param {() => Promise<void>} runTask 本次播放的完整任务（起播 → 等主录制结束）
   * @param {string} [lang] 识别语言（缺省中文普通话）
   * @returns {Promise<{ok: true, segments: Array<{start: number, end: number, text: string}>}
   *                  | {ok: false, error: string}>}
   */
  async function captureSpeech(audioTrack, runTask, lang) {
    const probed = probe();
    const speechLang = isSupportedLang(lang) ? lang : pickDefaultLang();
    if (!probed.ok || !audioTrack || typeof runTask !== 'function') {
      // 无论能否识别，主播放都必须照常执行一次（旁路失败不影响视频导出）
      if (typeof runTask === 'function') await runTask();
      if (!probed.ok) return { ok: false, error: probed.reason };
      return { ok: false, error: !audioTrack ? '原视频没有可用音轨' : '缺少播放任务回调' };
    }

    const Ctor = getCtor();
    slog(
      '采集会话开始：lang=' + speechLang + '，音轨 ' +
        (audioTrack.kind || 'audio') + '/' + (audioTrack.readyState || 'live')
    );
    const H = {
      segments: [], // 已确认的片段
      t0: 0, // 时间轴原点（performance.now 基准）
      anchored: false, // 原点是否已锚定
      uttStart: null, // 当前这句话的起始时刻（首次出现该结果时记录）
      lastEnd: 0, // 已产出片段的结束时刻（保证时间轴单调递增）
      lastFinalIndex: -1, // 已入库的最终结果下标（防止同一条最终结果被重复上报）
      stopping: false, // 是否已进入收尾（停止自动续接）
      closed: false, // 会话是否已彻底结束（收尾完成后不再接受任何结果）
      fatal: '', // 致命错误码（出现后不再续接）
      restarts: 0,
      restartTimer: 0,
    };

    const firstReady = deferred();
    let currentEnd = null; // 当前这一轮识别的 onend（收尾时等待它）

    function anchor() {
      if (H.anchored) return;
      H.anchored = true;
      H.t0 = performance.now();
    }

    /** 距起播已过去的秒数（时间轴原点未锚定时返回 0，避免产生天文数字时间戳） */
    function elapsed() {
      if (!H.anchored) return 0;
      return Math.max(0, (performance.now() - H.t0) / 1000);
    }

    function handleStart() {
      firstReady.resolve();
    }

    function handleAudioStart() {
      anchor();
      firstReady.resolve();
    }

    function handleResult(ev) {
      // 注意：收尾期间（stop() 之后、会话彻底关闭之前）到达的最终结果**必须保留** ——
      // 识别服务的输出天然滞后于播放，丢掉它们就等于丢掉最后几句字幕。
      if (H.closed || !ev || !ev.results) return;
      const now = elapsed();
      const from = Number.isInteger(ev.resultIndex) && ev.resultIndex >= 0 ? ev.resultIndex : 0;
      for (let i = from; i < ev.results.length; i++) {
        const result = ev.results[i];
        const text = normalizeText(result && result[0] && result[0].transcript);
        if (!text) continue;
        if (!result.isFinal) {
          // 中间结果只用来记录「这句话从何时开始」，不入库
          if (H.uttStart === null) H.uttStart = now;
          continue;
        }
        // 同一条最终结果被重复上报时只取首次（每轮识别的下标从 0 重新计数，
        // 因此下标在 startCycle 中重置）
        if (i <= H.lastFinalIndex) continue;
        H.lastFinalIndex = i;
        // 结果事件不带音频时间戳：终点取「确定时刻」，起点优先取该结果的首次出现时刻，
        // 没有则用字数估算；并夹在「上一段结束」与「终点 - 最短时长」之间，保证单调不重叠。
        const end = Math.max(now, H.lastEnd + MIN_SEGMENT_SEC);
        const rawStart = H.uttStart !== null ? H.uttStart : end - estimateDuration(text);
        const start = clamp(rawStart, H.lastEnd, Math.max(H.lastEnd, end - MIN_SEGMENT_SEC));
        H.segments.push({ start, end, text });
        H.lastEnd = end;
        H.uttStart = null;
        slog(
          '片段 ' + H.segments.length + '：' + start.toFixed(2) + 's → ' + end.toFixed(2) + 's（' + text.length + ' 字）'
        );
      }
    }

    function handleError(ev) {
      const code = String((ev && ev.error) || 'unknown');
      // 静音段没有识别到语音、以及我们自己 stop()/abort() 触发的 aborted，都属正常
      if (code === 'no-speech' || code === 'aborted') return;
      if (FATAL_ERRORS.indexOf(code) >= 0) {
        H.fatal = H.fatal || code;
        H.stopping = true; // 不再续接，让主流程照常走完
        slog('致命错误，停止续接：' + code + '（' + describeError(code) + '）');
        return;
      }
      slog('识别错误：' + code);
    }

    function handleEnd() {
      if (currentEnd) currentEnd.resolve();
      scheduleRestart();
    }

    /** `continuous` 模式下识别服务仍可能在静音段自行结束：自动续接，避免整段静音后丢句 */
    function scheduleRestart() {
      if (H.stopping || H.fatal || H.restartTimer) return;
      if (H.restarts >= MAX_RESTARTS) {
        H.fatal = H.fatal || 'too-many-restarts';
        return;
      }
      H.restarts += 1;
      H.restartTimer = setTimeout(() => {
        H.restartTimer = 0;
        if (H.stopping || H.fatal) return;
        startCycle();
      }, RESTART_DELAY_MS);
    }

    const recognition = new Ctor();
    recognition.processLocally = true; // 关键：只允许本机识别，音频不出本机
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.lang = speechLang;
    recognition.onstart = handleStart;
    recognition.onaudiostart = handleAudioStart;
    recognition.onresult = handleResult;
    recognition.onerror = handleError;
    recognition.onend = handleEnd;

    /** 起一轮识别（首轮与后续续接共用；上一轮已 end，结果列表重新从 0 计数） */
    function startCycle() {
      H.uttStart = null;
      H.lastFinalIndex = -1;
      currentEnd = deferred();
      try {
        recognition.start(audioTrack);
      } catch (err) {
        // start() 抛错（例如实例已在运行 / 不支持指定音轨）：记录为致命，由调用方如实报告
        H.fatal = H.fatal || 'start-failed';
        H.stopping = true;
        ERROR_TEXT_EXTRA['start-failed'] = '无法从音轨启动语音识别：' + message(err);
        slog('识别启动失败：' + message(err));
        if (currentEnd) currentEnd.resolve();
      }
    }

    startCycle();
    // 等识别服务真正开始采集再起播，避免开头第一句被漏掉；等不到就照常起播（宁漏首句不卡导出）
    await Promise.race([firstReady.promise, sleep(AUDIO_READY_TIMEOUT_MS)]);
    anchor();

    let taskError = null;
    try {
      await runTask();
    } catch (err) {
      taskError = err;
    }

    // 收尾：停止采集 → 等尾部「最终结果」到达（识别可能滞后于播放）→ 彻底断开回调
    H.stopping = true;
    if (H.restartTimer) {
      clearTimeout(H.restartTimer);
      H.restartTimer = 0;
    }
    const pendingEnd = currentEnd;
    try {
      recognition.stop();
    } catch (err) {
      /* 未在运行时 stop() 会抛错，属正常 */
    }
    if (pendingEnd) await Promise.race([pendingEnd.promise, sleep(FLUSH_TIMEOUT_MS)]);
    // 尾部结果已收完：此后不再接受任何回调（避免会话结束后仍有事件改写结果）
    H.closed = true;
    try {
      recognition.abort();
    } catch (err) {
      /* ignore */
    }
    recognition.onstart = null;
    recognition.onaudiostart = null;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;

    // 主任务失败时把原始错误抛回（错误要尽快上报，不被识别问题掩盖）
    if (taskError) throw taskError;
    slog('采集会话结束：片段 ' + H.segments.length + ' 条，续接 ' + H.restarts + ' 次' + (H.fatal ? '，致命错误 ' + H.fatal : ''));
    if (H.fatal) return { ok: false, error: describeError(H.fatal) };
    if (!H.segments.length) return { ok: false, error: '未识别到语音内容（区间内可能没有人声）' };
    return { ok: true, segments: H.segments };
  }

  /** 错误码 → 面向用户的中文原因 */
  function describeError(code) {
    return ERROR_TEXT_EXTRA[code] || ERROR_TEXT[code] || '语音识别失败（' + code + '）';
  }

  // ===================== 序列化 / 文件名 =====================

  function pad(value, width) {
    return String(value).padStart(width, '0');
  }

  /** 毫秒 → SRT 时间戳 `HH:MM:SS,mmm`（直接按毫秒计算，避免秒↔毫秒往返的浮点误差） */
  function msToSrtTime(ms) {
    const total = Math.max(0, Math.round(ms));
    const h = Math.floor(total / 3600000);
    const m = Math.floor((total % 3600000) / 60000);
    const s = Math.floor((total % 60000) / 1000);
    return pad(h, 2) + ':' + pad(m, 2) + ':' + pad(s, 2) + ',' + pad(total % 1000, 3);
  }

  /** 秒 → SRT 时间戳 `HH:MM:SS,mmm` */
  function srtTime(sec) {
    return msToSrtTime((Number(sec) || 0) * 1000);
  }

  /**
   * 片段 → SRT 文本。
   * 防御性处理：丢弃空文本、保证时间轴单调递增且每条至少有 1ms，
   * 避免个别识别服务给出零长片段后生成无法解析的字幕。
   * @param {Array<{start: number, end: number, text: string}>} segments
   */
  function toSrt(segments) {
    const list = Array.isArray(segments) ? segments : [];
    const lines = [];
    let index = 0;
    let lastEndMs = 0;
    for (const seg of list) {
      const text = normalizeText(seg && seg.text);
      if (!text) continue;
      const startMs = Math.max(lastEndMs, Math.round((Number(seg.start) || 0) * 1000));
      let endMs = Math.round((Number(seg.end) || 0) * 1000);
      if (!(endMs > startMs)) endMs = startMs + 1;
      index += 1;
      lines.push(String(index));
      lines.push(msToSrtTime(startMs) + ' --> ' + msToSrtTime(endMs));
      lines.push(text);
      lines.push('');
      lastEndMs = endMs;
    }
    return lines.length ? lines.join('\n') : '';
  }

  /**
   * 片段 → 纯文本（每句一行，不带时间码）。
   * @param {Array<{start: number, end: number, text: string}>} segments
   */
  function toTxt(segments) {
    const list = Array.isArray(segments) ? segments : [];
    return list
      .map((seg) => normalizeText(seg && seg.text))
      .filter(Boolean)
      .join('\n');
  }

  /**
   * 由视频文件名推导字幕文件名：同名不同扩展名
   * （`2026-09-18 YouTube.mp4` → `2026-09-18 YouTube.srt`）。
   */
  function subtitleFileName(videoFilename, ext) {
    const raw = String(videoFilename || '');
    const base = raw.replace(/\.[A-Za-z0-9]+$/, '') || 'video';
    return base + '.' + (ext || 'srt');
  }

  return {
    // 常量 / 配置
    PREF_KEY,
    PREF_DEFAULT,
    LANG_PREF_KEY,
    LANGS,
    FALLBACK_LANG,
    PACK_SETTINGS_URL,
    // 能力与语言包
    probe,
    checkLang,
    installLang,
    reinstallLang,
    verifyStart,
    forgetStartCheck,
    isSupportedLang,
    langLabel,
    pickDefaultLang,
    // 采集与序列化
    captureSpeech,
    toSrt,
    toTxt,
    subtitleFileName,
    // 偏好
    readPref,
    writePref,
    readLangPref,
    writeLangPref,
  };
})();
