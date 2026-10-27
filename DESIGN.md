# YouTube 播放器录制插件 设计文档

> 项目：Chrome Manifest V3 浏览器扩展 —— 在 YouTube 播放页手动点击触发，捕获当前标签页完整画面与页面内音频，用 Canvas 裁剪出播放器区域，输出带音频的视频文件并下载到本地：原生优先输出 **MP4（H.264/AAC）**，浏览器或系统不支持时自动回退 **webm**。
> 技术约束：仅使用浏览器原生 JavaScript / TypeScript（TS 仅作类型标注），无 ffmpeg、无构建步骤、不引远程脚本（MP4 由 `MediaRecorder` 原生录制，不引入录后转码）。
> **唯一例外**：为在「同时保存音频」中输出真 MP3（浏览器原生不具备任何 MP3 编码能力），随包内置一份纯 JS 编码器 `src/vendor/lamejs.min.js`（lamejs 1.2.1 / LGPL-3.0 / 未做修改），详见 4.9。

> **重要架构变更（阶段八）**：录制控件已从「页面内注入浮层」上移到**扩展图标弹窗（popup）**，content script 变为**零注入**的无界面脚本。
> 原因：`chrome.tabCapture` 捕获的是整个标签页的合成画面，任何注入到页面里的浮层（面板 / 模态框 / 加载遮罩 / toast）都会与播放器一起被合成进捕获帧、出现在最终视频中；而播放器区域会随全屏 / 剧场模式 / 窗口尺寸变化，「浮层恰好不压到播放器」无法稳定保证。popup 是独立扩展页面，不属于被捕获标签页的渲染内容，因此画面永远干净。
> 影响章节：2.2 职责划分、2.3 消息协议、2.4 时序主线（页面内 UI 相关内容已成为历史留档）。

> **补充变更（阶段九）**：录制期间会在页面里注入一层**交互锁定遮罩**（`content/guard.js`），用于禁止滚动 / 缩放告警 / 屏蔽点击与播放器快捷键，防止录制中途操作页面导致画面错位或录制中断。它采用「按播放器画面矩形挖洞」的聚光灯方案，**不会覆盖被录画面**，详见第 4 节。

> **补充变更（阶段十一）**：新增**开始录制前倒计时**（默认 3 秒，设置页可调 0–10 秒）。它运行在**捕获开始之前**：页面浮层归零 → 先撤掉浮层 → 再开始捕获，因此倒计时本身绝不会进入成片（`content/countdown.js`），详见第 4.7 节。

> **补充变更（阶段十四）**：编辑窗口新增可选产物「生成 TXT / SRT 字幕」，用 Chrome 的**端上（本机）语音识别**（强制 `processLocally = true`）把所选区间转成 `.srt` 与 `.txt`；语言包未安装时弹模态框引导下载。**不新增任何权限、不发任何网络请求、不引入任何第三方代码**，详见第 4.10 节。

---

## 1. 底层能力清单（任务 1）

### 1.1 Chrome 扩展专属接口

| 接口 | 用途 | 说明 |
| --- | --- | --- |
| `chrome.tabCapture.getMediaStreamId({targetTabId})` | 为当前标签页申请可消费的 streamId | 在用户手势链路内由 background 调用，再交给 offscreen 用 `getUserMedia` 消费 |
| `chrome.tabCapture.onStatusChanged` | 监听捕获状态（可选兜底） | 用于异常时提示 |
| `chrome.downloads.download` | 把组装好的视频文件（mp4/webm）保存到本地 | MV3 权限 `downloads` |
| `chrome.downloads.onChanged` | 监听下载完成，释放临时 URL | 避免内存泄漏 |
| `chrome.action` | 点击插件图标入口 | 本设计配置 `default_popup`，popup 即录制控制台（开始 / 停止并保存 / 状态 / 计时 / 提示）；`setBadgeText` 用于在图标上显示 `REC` 等状态 |
| `chrome.tabs` | 向录制标签页的 content script 转发消息 | popup / background 使用 |
| `chrome.runtime` | 扩展内上下文间消息 | background / content / offscreen 统一走 `runtime.onMessage` |
| `chrome.offscreen` | 创建离屏文档承载捕获/裁剪/录制 | MV3 专用，`reason: USER_MEDIA` |

### 1.2 权限模型

- `tabCapture`：**受限权限**。仅允许扩展自身页面发起捕获；对受保护内容（DRM/Widevine）返回的轨道会被加密，画面为黑屏。合规要点：捕获只能在**用户点击「开始录制」后**由扩展发起，绝不后台静默自启。
- `downloads`：允许扩展保存 webm 到本地。
- `activeTab`：用户点击 action 时授予当前标签页临时访问权；配合 `preferCurrentTab` 缩小捕获面。
- `offscreen`：创建离屏文档所需。
- `storage`（仅 `session` 级）：点击「开始录制」时将启动意图写入 `chrome.storage.session`，作为跨 Service Worker 生命周期 / 上下文消息转发丢失时的启动兜底（离屏加载后自查该标记自行启动）。会话级内存，浏览器会话结束即清除，不存任何用户数据。
- `notifications`（阶段十新增）：全屏录制状态指示 —— 录制中常驻一条系统通知（浮在全屏之上、不属于被捕获标签页，绝不会入画），并提供「停止并保存」按钮。
- `host_permissions`：无需额外声明——content script 通过 `content_scripts.matches` 注入即可，不需要网络权限。
- 最小权限核对：`tabCapture` + `downloads` + `activeTab` + `offscreen` + `notifications`。

### 1.3 浏览器 Web 原生接口

| 能力 | 在本项目中的角色 |
| --- | --- |
| `MediaStream` / `MediaStreamTrack` | `tabCapture` 返回全页流；拆分 audio/video 轨；`new MediaStream()` 重组裁剪后视频轨 + 原始音频轨 |
| `MediaRecorder` | 录制 `finalStream` 分片：`video/mp4`（H.264 `avc1.*` + AAC `mp4a.40.2`）优先，探测/构造失败逐级回退 `video/webm`（vp9 → vp8）；绝不二次转码 |
| Canvas 2D（`canvas.captureStream` / `ctx.drawImage`） | 逐帧裁剪播放器区域画面；canvas 输出仅含视频轨的流 |
| `getBoundingClientRect` | 获取播放器容器相对视口的 CSS 像素矩形 |
| `requestAnimationFrame` | 逐帧绘制循环（画面裁剪的唯一原生手段） |
| 隐藏 `video` 元素 | 消费 `tabCapture` 全页流，作为 drawImage 的图像源 |
| `URL.createObjectURL` / `URL.revokeObjectURL` | 把 Blob 变成可下载 URL；下载后释放 |
| `Blob` | 组装 webm 分片 |
| `MutationObserver` / `resize` / `scroll` / `fullscreenchange` | 播放器尺寸/位置变化的实时监听 |
| `devicePixelRatio` / `visualViewport` / `innerWidth` | CSS 像素 → 捕获帧物理像素的换算基准（高分屏 / 缩放场景防错位；实际比例由离屏用帧尺寸实测得出） |

### 1.4 技术边界

- 不安装任何 npm 第三方包；无构建产物依赖，`src/` 直接作为「加载已解压的扩展程序」目录。
- 运行时全部为原生 JavaScript（含 JSDoc 类型标注）；TS 仅以 `.d.ts` 声明形式存在于 `src/types/` 供编辑器/LSP 提示。
- 无任何二次转码：输出格式由 `MediaRecorder` 原生决定——新版 Chrome（≥126，按平台/编码器逐步放行）原生输出 `video/mp4`（H.264 + AAC）；旧版 Chrome 或平台缺 H.264/AAC 编码器时回退 `video/webm`（vp9/vp8 + opus）。录制前在 content 侧做同款探测，无法输出 MP4 时弹框告知原因。

### 1.5 安全性设计约束

- 录制**必须**由用户在页面上的「开始录制」按钮点击触发（content script 收到 click → 消息链到 offscreen 发起 `tabCapture`），后台/SW 绝不静默自动开启捕获。
- 捕获期间 UI 明确展示录制状态（红点/文案）；所有媒体轨道在录制结束后显式 `stop()`，杜绝红点残留。
- 权限最小化；离屏文档仅在有录制需求时创建，结束后关闭。

---

## 2. 总体架构与模块划分（任务 2）

```
src/
├── manifest.json          # MV3 清单
├── background.js          # Service Worker：消息路由、offscreen 生命周期、心跳、系统通知（阶段十）、倒计时启动链（阶段十一）
├── shared/
│   ├── hotkey.js          # 「开始 / 停止录制」快捷键公共定义（popup / content 共用）
│   ├── indicator.js       # 全屏录制状态指示三开关（pip / notif / border）的读写（阶段十）
│   └── countdown.js       # 「开始录制前倒计时」秒数的读写（默认 3 秒，0–10；阶段十一）
├── content/
│   ├── ui.js              # 【已废弃】注入层 UI 组件（已移入 popup）
│   ├── guard.js           # 录制期页面交互锁定遮罩（按播放器画面矩形挖洞）+ 全屏黑边红框（阶段十）
│   ├── pip.js             # 全屏 Document PiP 置顶状态窗：REC + 计时 + 停止按钮（阶段十）
│   ├── countdown.js       # 开始录制前的页面倒计时浮层（环形进度 + 取消；捕获前必定撤除，阶段十一）
│   └── content.js         # content script 主逻辑：定位播放器、上报矩形、开关遮罩
├── offscreen.html         # 离屏文档宿主（捕获/裁剪/录制/下载全在离屏完成）
├── offscreen.js           # tabCapture → 隐藏 video → canvas 裁剪 → MediaRecorder
├── popup.html / popup.js  # action 入口：录制控制台 + 设置弹窗
├── types/
│   └── chrome-ext.d.ts    # chrome.* 扩展 API 类型声明（仅类型标注用）
└── icons/                 # 16/48/128 图标
```

### 2.1 为什么必须有 offscreen document

1. `chrome.tabCapture` **不可从 content script 调用**（content script 只能访问有限的 `chrome.*` API）。
2. 裁剪需要 `video` + `canvas` + `MediaRecorder`，这些必须运行在有 DOM 的 Window 上下文。
3. popup 一旦失焦即关闭，无法承载长时间录制。
4. Service Worker 无 DOM，无法 `drawImage` / `MediaRecorder` 全流程。
5. ⇒ 唯一正确落点是 **offscreen document**：由 background 按需创建，承载裁剪 → 录制 → 下载全链路；capture 的正确做法是 background 在用户手势链路内调用 `chrome.tabCapture.getMediaStreamId()`，再由 offscreen 用 `getUserMedia()` 直接消费该流。

### 2.2 渲染层职责划分

| 上下文 | 职责 | 为什么 |
| --- | --- | --- |
| content script | **自身零注入**（不创建任何 DOM / 不注入样式）；定位播放器元素；上报视口基准（CSS 尺寸 / DPR / 可视视口偏移）；实时上报播放器矩形；页面隐藏/跳转通知；随会话开关录制期锁定遮罩 | 只有它能访问 YouTube 页面 DOM 与布局坐标；任何覆盖被录画面的浮层都会被录进视频 |
| content/guard.js | 录制期交互锁定遮罩：按画面矩形挖洞的黑底半透明遮罩 + 洞内全透明拦截层 + 滚动/快捷键拦截 + 尺寸变化告警；会话结束即移除 | 唯一允许在页面里创建 DOM 的模块，且几何上永不覆盖被录画面（见第 4 节） |
| popup | 录制控制台：开始 / 停止并保存 / 状态 / 计时 / 错误与提示 / 画面微调（裁剪偏移校准） | 独立扩展页面，不属于被捕获标签页的渲染内容，绝不会入镜 |
| offscreen | `tabCapture`、隐藏 video 播放、canvas 逐帧裁剪、合并音视频、`MediaRecorder`、组装 Blob、`chrome.downloads.download` | 只有它能拿到 tab 流并操作媒体 DOM |
| background | 创建/关闭 offscreen、路由消息、**维护全局录制状态（storage.session 持久化）与图标徽标** | Service Worker 是生命周期管理者；popup 会失焦关闭，状态必须有常驻归属 |

### 2.3 消息协议（`chrome.runtime.onMessage`）

**popup → background（录制控制入口）**
- `{ type: 'YR_START', tabId }`：开始录制（**带回执**：background 确保离屏就绪并转发 `REC_START` 后，回复 `{ok:true}` / `{ok:false,busy:true,phase}` / `{ok:false,code,message}`；离屏未就绪时按 1.5s 节奏重发，上限约 9s）
- `{ type: 'YR_STOP' }`：停止并保存（background 广播 `REC_STOP` 给离屏）；若仍在倒计时则视为放弃本次录制
- `{ type: 'YR_RESET' }`：强制复位残留会话后重新开始
- `{ type: 'YR_GET_STATE' }`：弹窗打开/收到广播时回查 `{phase, startedAt, durationMs, error, notice, tabId, countdownSec, countdownEndsAt}`
- `{ type: 'YR_CANCEL_COUNTDOWN' }`：取消进行中的倒计时（弹窗 / 全屏 PiP 的「取消倒计时」按钮）

**background ↔ content（阶段十一，开始录制前倒计时）**
- `{ type: 'YR_COUNTDOWN_START', seconds }`：请页面显示倒计时浮层（带回执；页面不可用时 background 降级为立即开始）
- `{ type: 'YR_COUNTDOWN_DONE' }`：页面倒计时归零**且浮层已从 DOM 移除**后发出，background 收到才真正开始捕获
- `{ type: 'YR_COUNTDOWN_CANCEL' }`：双向取消（页面 Esc / 卡片按钮 → background；background 取消 → 页面撤浮层）

**content ↔ background**
- `{ type: 'YR_PING' }`：popup 经 `tabs.sendMessage` 探测页面脚本是否已注入（能回执即说明当前页是 YouTube 且脚本就绪）
- `{ type: 'YR_RECT_ON' }` / `{ type: 'YR_RECT_OFF' }`：background 开关 content 的播放器矩形心跳（空闲时零开销）
- `{ type: 'PLAYER_RECT', rect, dpr, hasPlayer }`：content 高频上报播放器矩形（带 DPR）
- `{ type: 'PAGE_HIDDEN' }` / `{ type: 'PAGE_LEAVING' }`：录制中切页/刷新兜底
- `{ type: 'UI_ACTION', action: 'toast', payload }`：content（遮罩）发出的提示——目前仅「录制中检测到窗口尺寸变化」一条，由 background 记入 `notice`、popup 实时展示（复用离屏提示链路，无需新增消息类型）

**background → content（阶段十，全屏状态指示）**
- `{ type: 'YR_PIP_STATE', phase, startedAt, durationMs }`：录制 phase 每次变化（`setPhase`）广播，content/pip.js 置顶状态窗据此刷新文案与计时
- `{ type: 'YR_PIP_CFG', enabled }`：popup 设置里关掉「置顶状态窗」时下发，content/pip.js 立即收起已打开的小窗

**offscreen → 其它上下文（广播）**
- `{ type: 'REC_STATE', phase, payload? }`：`idle | capturing | recording | stopping | exported | error`；background 据此更新全局状态与徽标，popup 直接监听并刷新界面
- `{ type: 'UI_ACTION', action: 'modal'|'toast', payload }`：提示文案；页面内已无 UI，由 background 记入状态、popup 展示
- `{ type: 'DOWNLOAD_RESULT', ok, message? }`

**offscreen → background**
- `{ type: 'OFFSCREEN_READY' }`：离屏脚本就绪信号；background 收到后补发所有排队中的启动请求
- `{ type: 'YR_LOG', text }`：离屏诊断日志，转发到 SW 控制台供排查

**跨上下文（storage.session 兜底）**
- 启动意图键 `yrPendingStart`：content 点击开始后由 background 先写入（早于离屏创建），离屏加载完成时自查、或经 `storage.onChanged` 实时感知，在 `idle` 状态下自行 `begin()`。SW 休眠/重启、消息转发丢失均不影响该路径。

> 健壮性说明：
> - 离屏是唯一录制核心（单例）。`REC_START` 仅在离屏 `idle` 时受理并回执（`{ok:true}`）；非空闲时如实回执 `{ok:false,busy:true,phase}`，由发起侧区分处理：`preparing` 视为启动进行中继续等待；`recording/stopping/exported` 由 popup 展示「强制复位并重新开始」（`REC_RESET` 清理残留会话）。
> - background 对启动请求做带去重回执的重发（约 1.5s/次，上限约 9s），容忍离屏刚创建时消息丢失；与 `storage.session` 启动意图自查、`OFFSCREEN_READY` 补发队列三重兜底。
> - 弹窗会失焦关闭，故状态以 background 为准：内存态 + `storage.session` 持久化 + 启动水合，SW 重启后重开弹窗仍能看到真实状态；`chrome.action` 徽标提供不开弹窗的状态提示。
> - 每次会话结束（`broadcastIdle`）重置 `finalized`，保证失败/复位后会话可再次启用。
> - 诊断：background/offscreen 输出 `[YR-*]` 日志；错误由 `REC_STATE error` 回传，在 popup 中展示。

### 2.4 关键时序（数据流主线）

1. 用户在 YouTube 播放页点击扩展图标 → popup（录制控制台）打开 → 探测当前页脚本就绪后启用「开始录制」。
2. 用户点「开始录制」→ popup 发 `YR_START` → background 状态转 `capturing`、开启矩形心跳、转发 `REC_START`（带回执，必要时重发）；content 收到 `YR_RECT_ON` 时启用页面锁定遮罩，首次心跳把播放器矩形交给遮罩完成挖洞（遮罩早于首帧就位，绝不会出现在视频里）。
3. background 确保 offscreen 存在并转发 `REC_START`。
4. background 调用 `chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id })` 获取 `streamId`，并把它发送给 offscreen。
5. 拆分：`videoTrack` 交给隐藏 `<video>`；`audioTrack` 暂存（若缺失弹警告 toast，录无声）。
6. content 通过 `getBoundingClientRect` 定位播放器元素，经 `PLAYER_RECT` 高频上报矩形 **与视口基准**（视口 CSS 尺寸、`devicePixelRatio`、可视视口偏移/缩放）。
7. offscreen 隐藏 `<video>` 播放 `tabStream`；隐藏 `<canvas>`（尺寸 = 换算后的播放器宽高，取偶数）每帧 `drawImage(video, sx, sy, sw, sh, 0, 0, cw, ch)` 完成裁剪。
   - 换算采用**实测比例**：`帧像素尺寸 ÷ 视口 CSS 尺寸 = 每 CSS 像素对应的帧像素数`，而不是 `rect × devicePixelRatio`。
     原因：`帧尺寸 = CSS 视口 × DPR` 只是常见情况下的巧合，页面缩放 / 系统缩放 / Chrome 对超大画面降采样时并不成立；
     一旦实际比例小于 DPR，裁剪区就会整体偏左上 —— 表现为「录进了播放器上方的网页内容、播放器下半部分丢失」。`devicePixelRatio` 仅在拿不到视口尺寸时兜底。
   - 录制开始后**锁定画布尺寸**（中途改分辨率会导致编码异常 / 画面被拉伸或裁掉），输出宽高取偶数（H.264 要求偶数尺寸）。
8. `canvas.captureStream(30)` 得到裁剪视频轨；`new MediaStream([videoTrack, audioTrack])` 合并为 `finalStream`。
9. `new MediaRecorder(finalStream, {mimeType: 候选链首个可用项})` `start()` 录制；候选链为 `video/mp4`（`avc1.*`+`mp4a.40.2` 多档）优先、失败逐档回退 `video/webm`。
10. 用户在 popup 点「停止并保存」→ 状态转 `stopping`（弹窗展示「正在组装视频文件」）→ offscreen 停帧循环、停 video、停全部 track、`recorder.stop()`。
11. `ondataavailable` 分片 → `onstop` 组装完整 Blob（type 取 `recorder.mimeType`，`.mp4`/`.webm` 由输出格式决定）→ `URL.createObjectURL` → `chrome.downloads.download`。
12. `downloads.onChanged` 完成后 `revokeObjectURL`；popup 收到 `DOWNLOAD_RESULT` 展示「已保存到下载目录（时长 xx:xx）」；background 收到 `idle` 后关闭 offscreen、关闭矩形心跳，全链路复位。content 收到 `YR_RECT_OFF` 时移除遮罩 DOM 与全部监听，页面恢复原状（失败 / 强制复位 / 页面卸载同样走这条清理路径）。

---

## 3. 边界情况与坑点清单（任务 18 依据）

| # | 坑点 | 对策 |
| --- | --- | --- |
| 1 | 录制中切换标签页：tabCapture 只对激活标签页有效，切走会静止/中断 | content 监听 `visibilitychange/pagehide` → 提示 + 停止流程兜底 |
| 2 | 高分屏 / 缩放：CSS 像素 ≠ 捕获物理像素，且比例未必等于 DPR | content 一并上报视口 CSS 尺寸与 DPR，离屏按「帧尺寸 ÷ 视口 CSS 尺寸」实测比例裁剪（DPR 仅兜底）；极端缩放组合下若仍有固定偏差，可用弹窗「画面微调」手动校准偏移 |
| 3 | 播放器 DOM 变化（全屏/缩放/滚动） | content 用 `MutationObserver` + `resize/scroll/fullscreenchange` 监听，事件与周期心跳双保险上报 |
| 4 | 逐帧 drawImage 的 CPU 开销 | 文档注明；提供 30fps 固定输出（`captureStream` 帧率独立于 rAF），不做多余帧绘制。可选项：长时录制若需降低 CPU 占用，可在 `drawLoop` 内对 rAF 做帧节流（例如隔帧绘制），`captureStream` 输出帧率随之下降 |
| 5 | DRM/Widevine：tabCapture 对受保护内容输出黑屏 | 录制开始 ~2s 后离屏采样画面中心像素，近似全黑则弹模态框告知（公开视频不受影响） |
| 6 | 音频只能取 `tabCapture` 原始 audioTrack，canvas 无音频能力 | audioTrack 全程不经过 canvas，直接并入 finalStream |
| 7 | 用户手势约束：capture 必须由点击驱动 | 状态机保证 REC_START 仅由按钮 click 发出 |
| 8 | 资源释放：不 `track.stop()` 会常驻红点 | 停止流程统一 stop 全部 track + `video.srcObject=null` + 关闭 offscreen |
| 9 | 格式：优先 MP4(H.264/AAC)，不支持回退 webm | mimeType 候选链：`video/mp4`（`avc1`+`mp4a.40.2` 多档）→ `video/mp4` → webm(vp9 → vp8)；构造与探测都纳入循环，单档失败自动落回下一档；全程不二次转码 |
| 10 | DOM 残留与内存泄漏 | 全部自定义节点统一 `yr-recorder-` 前缀；`cleanupYR()` 批量移除节点/监听/动画，供完成、异常、页面离开时调用 |
| 11 | **播放器元素盒子 ≠ 真实画面**：`<video>` 默认 `object-fit: contain`，剧场模式留白 / 21:9 / 4:3 / 竖屏片源时画面被等比内接居中，盒子上下多出的部分不是视频内容 | content 用 `videoWidth/videoHeight` 结合 `object-fit` / `object-position` 计算**真实绘制画面矩形**（命中容器时取内部 `<video>`），并夹进视口、上报可见比例；只录画面本身，不录黑边与留白 |
| 12 | `visualViewport.offsetTop/offsetLeft` 在桌面 Chrome 部分版本返回文档滚动量而非 0，原点修正会让裁剪区整体上移 | 仅在确实捏合缩放（`vvScale` 偏离 1）时才做可视视口原点换算；画面矩形已在 content 侧夹进视口，离屏侧的 clamp 只作兜底 |
| 11 | 暗黑模式 | CSS 变量两套配色，`matchMedia('(prefers-color-scheme: dark)')` + YouTube 页面类名探测动态切换 |
| 12 | **录制中操作页面**：滚动 / 缩放 / 点击链接会改变布局或触发跳转，导致裁剪错位、画面拉伸，甚至录制中断丢数据 | 录制期注入交互锁定遮罩（第 4 节）：屏蔽点击 / 滚动 / 快捷键，并对窗口尺寸变化告警 |

---

## 4. 录制期页面锁定遮罩（阶段九）

### 4.1 目标与约束

| 目标 | 约束 |
| --- | --- |
| 遮住播放器画面以外的全部内容，让用户在录制期间点不到任何链接 / 按钮 | 遮罩**绝不能**出现在被录画面里（离屏按画面矩形裁剪，遮罩一旦压到画面即入镜） |
| 禁止滚动页面 | 不能改变页面布局（改 `overflow` 会让滚动条消失 → 布局位移 → 裁剪区漂移） |
| 提示用户「录制中请勿操作」 | 提示文案同样不能压到画面上 |
| 会话结束（完成 / 失败 / 复位 / 卸载）后页面恢复原状 | 不留 DOM、不留监听、不留样式 |

### 4.2 为什么不把播放器「抬到遮罩之上」

播放器嵌在多层 stacking context 中（`body → ytd-app → ytd-page-manager → ytd-watch-flexy → ytd-player → #movie_player …`），要把播放器抬到遮罩之上必须逐层改写祖先的 `position` / `z-index`：既侵入页面布局（布局一变，被录画面跟着变），又会在 YouTube 改版时失效。
因此采用**反向思路 —— 聚光灯挖洞**：遮罩铺满视口，只在播放器画面处留洞。

### 4.3 几何（关键：洞 ≥ 被录画面）

```
┌──────────────────────── 视口 ────────────────────────┐
│  上遮罩（半透明黑 0.66）                              │
├──────────┬───────────────────────────────┬───────────┤
│ 左遮罩    │   洞（= 画面矩形外扩 M）        │  右遮罩   │
│          │   ┌───────────────────────┐   │           │
│          │   │ 播放器真实画面（被录） │   │           │
│          │   └───────────────────────┘   │           │
│          │   洞内盖一层「全透明」拦截层     │           │
├──────────┴───────────────────────────────┴───────────┤
│  下遮罩 + 提示文案（录制中，请勿操作页面）             │
└──────────────────────────────────────────────────────┘
```

- **洞** = content 上报的播放器「真实画面矩形」外扩 `M` 像素，再夹进视口：
  `M = HOLE_MARGIN_BASE(10) + |用户在弹窗设置的画面微调偏移|`。
  外扩用于容忍裁剪换算的 1~2px 抖动；叠加校准偏移是因为裁剪区会随偏移平移，洞必须同步外扩。
- **洞内拦截层**：`background: transparent` + `pointer-events: auto`，`z-index` 与遮罩同级。
  作用：吞掉点击与悬停（用户点不到播放器、YouTube 控制条也不会因悬停弹出，画面更干净）。
  它是**全透明**的，不参与合成，即使与画面重叠也不改变任何像素 —— 双保险。
- **提示文案**只放在洞外（画面下方优先、上方次之）；空间不足时先降级为单行，仍放不下则隐藏 ——
  **宁可不提示，也不允许压到画面上**。
- 布局由 content 的矩形心跳驱动（约 120ms/次），天然跟随剧场模式 / 全屏 / 窗口尺寸变化。

### 4.4 交互拦截清单

| 渠道 | 处理 |
| --- | --- |
| 鼠标点击 / 悬停 | 遮罩（4 块）+ 洞内透明拦截层覆盖视口，`pointer-events: auto` 吞掉事件 |
| 滚轮 / 触摸滑动 | `wheel` / `touchmove` 捕获阶段 `preventDefault` |
| 滚动兜底 | `scroll` 监听把页面拉回录制开始时的滚动位置（不改 `overflow`，避免布局位移） |
| 键盘 | 拦截空格 / 方向键 / PageUp·Down / Home·End，以及 YouTube 快捷键 `f t k j l m i c` 与数字键（0–9 按百分比跳转）；全屏时拦截 `Esc`；不拦截带 Ctrl / Cmd / Alt 的组合键，也不打断输入框内的正常输入 |
| 中键自动滚动 | `mousedown(button===1)` / `auxclick` 阻止默认行为 |
| **窗口缩放** | 网页无权禁止（由操作系统控制）。检测到视口尺寸变化 → 遮罩上亮出告警行 + 广播 `UI_ACTION` 到弹窗，建议停止后重新录制；遮罩按新尺寸重新挖洞，保证仍不压到画面 |

### 4.5 生命周期

```
YR_RECT_ON  → guard.enable()  → 记录滚动位置 / 视口尺寸、绑定监听、等待首次矩形心跳布局显示
PLAYER_RECT → guard.layout(rect)（~120ms 一次，跟随布局变化；定位不到播放器时隐藏遮罩）
YR_RECT_OFF → guard.disable()  → 解绑监听、移除 DOM 与 style，页面恢复原状
pagehide    → guard.disable()
```

失败 / 强制复位 / 页面卸载都会由 background 发出 `YR_RECT_OFF`（或 `pagehide`），因此不存在遮罩残留。
全屏状态下浏览器只渲染全屏子树，遮罩宿主相应切换为全屏元素（`document.fullscreenElement`）；若全屏目标是 `<video>`（其子节点不渲染）则放弃遮罩 —— 此时画面铺满屏幕，本就没有可点的页面元素。

---

## 4.6 全屏录制期的可见状态指示（阶段十）

### 4.6.1 问题与约束

HTML 全屏时画面铺满屏幕：洞 = 被录画面 = 整屏，遮罩四块与提示文案没有任何可显示空间，用户看不到「是否在录制」。任何画在画面内的标识都会被离屏按画面矩形裁剪进成片 —— **「画面内可见」与「完全不入画」在全屏铺满时互斥**。因此把指示放到两个合法层：**被捕获标签页之外**（浏览器 / 系统层）与**裁剪区之外**（letterbox 黑边）。

| 指示手段 | 载体 | 全屏可见 | 是否入画 | 说明 |
| --- | --- | --- | --- | --- |
| 系统通知 | `chrome.notifications` | 是（系统层浮于全屏之上） | 否 | 录制中常驻一条 `requireInteraction` 通知作为指示，带「停止并保存」按钮；保存成功 / 失败各发一次性回执；SW 重启水合后自动恢复。开关 `yrIndNotif` |
| 置顶状态窗 | Document PiP（`content/pip.js`） | 是（Windows/macOS/Linux，独立置顶小窗） | 否 | REC 红点 + 实时计时 + 停止按钮。开关 `yrIndPip` |
| 黑边红框 | guard 遮罩内（`content/guard.js`） | 画面有 letterbox 时可见，铺满时自动隐藏 | 否 | 红框距画面矩形 ≥ `RING_GAP(12px)`，像素只落在裁剪区之外。开关 `yrIndBorder` |
| 图标徽标 + popup | `chrome.action` / popup | 退出全屏后 | 否 | 原有能力，始终兜底 |

三开关读写收敛于 `shared/indicator.js`（`storage.sync`，默认全开），popup 设置弹窗「全屏录制状态提示」分组控制。

### 4.6.2 置顶状态窗的打开时机（为什么只能由快捷键驱动）

`documentPictureInPicture.requestWindow()` 需要**瞬态用户激活**。全屏场景只能用页面快捷键（`content/hotkey.js` 的 keydown）开始录制 → 本次按键天然携带激活，`hotkey.js` 在按键任务内同步调用 `YRPip.openIfFullscreen()`：
- 内部自检：配置开启、页面处于 HTML 全屏、当前未在录制（录制中按键 = 停止，不再弹窗）、浏览器提供 Document PiP 且存在用户激活，任一不满足即静默跳过；
- 成功打开后由 background 经 `YR_PIP_STATE { phase, startedAt, durationMs }` 广播驱动文案与计时（每个 phase 变化由 `setPhase` 触发一次 `syncPipStateToTab()`）；
- 小窗内容全部由 content 在 isolated world 里写入（同源窗口），「停止并保存」按钮直接发 `YR_STOP`；录制结束（idle/exported/error）自动关闭；用户也可手动关闭（当次会话不再自动重开，停止仍走快捷键 / 通知按钮 / popup）。

popup 点击开始录制的场景用户不在全屏（点扩展图标需工具栏可见），页面内遮罩提示已足够，无需小窗 —— 该判断逻辑自洽。

### 4.6.3 黑边红框的几何（为什么不担心入画）

letterbox 只会成对出现：宽片源（21:9）左右黑边、高片源（4:3 / 竖屏）上下黑边。红框要求某侧黑边 ≥ `RING_GAP + RING_WIDTH + 2` 才在该侧绘制（上下成对 / 左右成对，各一条贯穿线）；任何一侧空间不足即不画该侧，画面铺满（黑边 = 0）时全部隐藏。红框离画面矩形留足 12px，即使裁剪换算存在 1~2px 抖动也切不到红框；红框 z 序高于半透明遮罩（像素本就在裁剪区外，与遮罩层级无关，绝不影响录制像素）。

### 4.6.4 平台注意

macOS 全屏（独立 Space）下系统通知与 Document PiP 的浮层行为取决于操作系统 / Chrome 版本，出现「全屏上看不到」时以系统通知 + 黑边红框兜底；Windows / Linux 上三者通常全部可见。所有指示都不属于被捕获标签页 → 输出视频恒不受影响。

---

## 4.7 开始录制前的倒计时（阶段十一）

### 4.7.1 问题与约束

| 目标 | 约束 |
| --- | --- |
| 点「开始录制」后留几秒把页面调整好（移开鼠标、切全屏、等控制条淡出） | 倒计时**绝不能**出现在成片里 |
| 用户随时可以反悔 | 取消后不能残留任何状态 / 不能开始捕获 |
| 不能因为倒计时把录制卡死 | 页面脚本异常 / 消息丢失 / 标签页关闭都要有确定行为 |

### 4.7.2 为什么「先撤浮层、后开捕获」是唯一正确时序

tabCapture 捕获整个标签页的合成画面，捕获期间任何页面浮层都会入画。因此倒计时不能放在
「捕获已开始、靠裁剪区外摆放来避让」（guard.js 的思路）—— 它必须整体前移到**捕获之前**：

```
点开始 → 页面显示倒计时（捕获未开始，浮层可见且安全）
       → 归零：淡出(160ms) → 移出 DOM → 等 SAFE_GAP(120ms)
       → 页面发 YR_COUNTDOWN_DONE → background 才调用 getMediaStreamId() 开始捕获
```

由**页面**驱动而不是由 background 数秒，是因为只有页面能保证「浮层确实已移除」与
「开始捕获」的先后次序；弹窗会失焦关闭、SW 会被回收，都不能承担这个时序保证。

### 4.7.3 为什么不在点击时就申请 streamId

`chrome.tabCapture.getMediaStreamId()` 返回的 ID **只能使用一次，未使用会在几秒钟后过期**
（官方文档明确说明）。倒计时 3–10 秒后再消费，提前申请的 ID 必然失效，
因此 `requestStart()` 一定在倒计时结束后才调用 `beginRecording()`。

### 4.7.4 取消与兜底

| 场景 | 处理 |
| --- | --- |
| Esc / 卡片「取消」按钮 | 页面发 `YR_COUNTDOWN_CANCEL` → background 撤状态回 `idle` |
| 弹窗「取消倒计时」/ 全屏 PiP 按钮 | `YR_CANCEL_COUNTDOWN` → 通知页面撤浮层 + 回 `idle` |
| 再按一次录制快捷键 | background 在 `countdown` phase 下视为取消（等同点取消） |
| 页面脚本不可用（未注入 / 需刷新） | `YR_COUNTDOWN_START` 无回执 → **降级立即开始**，绝不卡住录制 |
| 页面消息丢失 | background 兜底定时器（结束时刻 + 3s）强制开始，并先补发撤浮层指令 |
| 标签页关闭 / 跳走 / SW 重启 | 取消倒计时并回到 `idle`（SW 重启后绝不替用户静默开始捕获） |

### 4.7.5 呈现

- 浮层锚定在播放器画面中央（直观提示「录的是这块」），播放器定位不到时退回视口中央；
- 环形进度随剩余时间递减 + 大数字逐秒跳动（轻微缩放动画），下方「取消（Esc）」；
- 浮层只是一层很淡的遮罩且不吃点击（倒计时正是留给用户「点全屏 / 调播放器」的时间），只有中央卡片接收点击；
- 全屏时挂进 `document.fullscreenElement`（与 guard.js 同款宿主选择），全屏下同样可见；
- 弹窗与全屏 PiP 小窗同步显示剩余秒数与「取消倒计时」按钮。

---

## 4.8 保存后时间裁剪（阶段十二）

**目标**：视频保存成功后弹出询问框；用户选择「去裁剪」则打开一个新浏览器窗口播放该视频，
并以下方 iOS 风格的缩略胶片 + 左右把手时间条做**时间区间裁剪**；点「保存」用裁剪结果
**替换刚才已保存的原文件**（同名覆盖，仅 MP4 环境；回退 WebM 时另存新名）。

**为什么用 OPFS 中转，而不是直接把 Blob 传给新窗口**：Chrome 的消息通道只可靠传递
JSON 数据（Blob 无法稳定跨上下文传递）；`chrome.downloads` 只能拿到下载元数据、读不回文件内容；
扩展页面又禁止 `file://`。而 OPFS（Origin Private File System）是扩展自身 origin 的私有
文件系统，离屏文档 / 询问窗口 / 编辑窗口天然同源共享、无需新增权限、不依赖任何常驻上下文内存。

**新增上下文与职责**（新文件均为扩展自有页面，不注入任何站点）：

| 文件 | 上下文 | 职责 |
| --- | --- | --- |
| `shared/pending-video.js` | offscreen / ask / editor 共用 | 「待裁剪视频」OPFS 暂存读写（save/load/clear + session 元信息），唯一的数据交接口 |
| `ask.html` + `ask.js` | background 弹出的小窗 | 询问是否裁剪：是 → `chrome.windows.create` 打开 `editor.html`；否 → 清理暂存并关闭 |
| `editor.html` | 编辑窗口 | 播放器 + 控制行 + 时间裁剪条 + 区间信息 + 导出浮层 |
| `editor/editor.css` | 编辑窗口 | iOS 风格布局（视频上、胶片把手条中、按钮下），明暗两套主题 |
| `editor/trim-bar.js` | 编辑窗口 | iOS 风格双把手时间条组件（缩略胶片底、区间压暗/高亮、播放头、拖动/预览回调），纯 UI 组件 |
| `editor/exporter.js` | 编辑窗口 | 时间区间导出内核：隐藏 `<video>` seek 到起点 → canvas 逐帧 drawImage + `MediaElementAudioSourceNode` 取音轨 → `MediaRecorder`（mp4 优先/webm 回退）→ 覆盖保存原文件 |
| `editor/editor.js` | 编辑窗口 | 装配：读取暂存/选文件 → 生成胶片 → 选区间试听 → 调导出内核 → 替换原文件 |

**消息链路（对既有录制主流程几乎零侵入）**：

```
录制完成 → offscreen 组装 Blob → background 代理下载
  → background: downloads.onChanged(complete) → 状态 idle + 成功通知（原逻辑）
  → offscreen 收到 DOWNLOAD_RESULT{ok} → 先 broadcastIdle（不阻塞下一次录制）
      再 YRPendingVideo.save(Blob) 写入 OPFS → 广播 YR_EDITOR_PERSISTED{ok}
  → background 收到 YR_EDITOR_PERSISTED{ok} → chrome.windows.create(ask.html)（重复保存先去重）
  → ask「去裁剪」→ 打开 editor.html（数据仍在 OPFS，编辑器自行读取并清理）
  → 编辑器裁剪完成 → chrome.downloads.download({ filename: 原名, conflictAction:'overwrite' })
```

**技术边界**：时间裁剪 = 浏览器原生「重编码」（不依赖任何第三方库），
非容器级无损切割（后者需 mp4box / ffmpeg 之类）；导出耗时接近被选区间实际时长；
二次编码会带来轻微再压缩损耗。这些限制在编辑器内以提示文案说明。

---

## 4.9 保存时同时提取音频（阶段十三）

**目标**：编辑窗口「保存并替换原文件」左侧新增勾选项「同时保存音频」（默认勾选，偏好持久化在
`storage.sync` 的 `yrSaveAudio`）。勾选后，保存 MP4 的同时把**所选区间**的原声另存为一份独立音频文件。

### 4.9.1 为什么必须内置一个 MP3 编码器

浏览器**不存在**可用的原生 MP3 编码能力，三条可能路径均已排除：

| 路径 | 结论 |
| --- | --- |
| `MediaRecorder` | 只提供 AAC（`audio/mp4`）与 Opus（`audio/webm` / `audio/ogg`），无 `audio/mpeg` |
| `WebCodecs.AudioEncoder` | Chromium 内置 ffmpeg 只含 MP3 **解码**器，不含 LAME 编码器 |
| 自己封装容器 | MP3 是编码格式而非容器，无法像 MP4 那样靠封装蜕变 |

要输出货真价实的 `.mp3`，只能打包一份纯 JS/WASM 编码器。本阶段首版为守住「零第三方依赖」
边界而退让成 M4A（AAC），勾选项因此显示 `.m4a` 而不是用户预期的 `.mp3`；本次改为**内置
`vendor/lamejs.min.js`**（lamejs 1.2.1，LGPL-3.0，未做任何修改，约 156 KB），把 `.mp3`
变成默认输出，并把第三方代码收敛到**唯一一个本地文件**：不引 npm、不引构建步骤、
不引远程脚本（MV3 CSP 本身也禁止外链与 `eval`，lamejs 均不涉及）。

### 4.9.2 输出格式：主通路 + 候选链兜底

首选内置编码器主通路；其任一环节不可用则在**播放开始之前**判定并回退，界面文案据实显示扩展名：

1. **内置 lamejs**（AudioWorklet 采 PCM + Worker 编码）→ `.mp3`
2. `audio/mpeg` → `.mp3`（浏览器原生支持时才走，目前 Chrome 不支持）
3. `audio/mp4;codecs=mp4a.40.2` → `.m4a`（AAC-LC，与 MP4 音轨同族、兼容性最好）
4. `audio/webm;codecs=opus` → `.weba`
5. `audio/ogg;codecs=opus` → `.ogg`
6. `audio/webm` → `.weba`

### 4.9.3 为什么「边播边录」而不是离线解码

导出内核本来就要把选区实时播放一遍才能重编码画面。音频提取**搭同一次播放的顺风车**：

- **主通路**：在 Web Audio 图上再挂一个 `AudioWorkletNode`（`editor/pcm-worklet.js`），
  按 4096 帧（≈85 ms @48 kHz）批量取出原声 PCM，主线程零拷贝转交 `editor/mp3-worker.js`，
  由内置 lamejs 编码成 MP3 码流；
- **兜底通路**：复用同一音轨再挂一个纯音频 `MediaRecorder`；
- 两条链路都与主录制同时起停 —— 不额外播放一遍、不额外等待（导出耗时不变）；
- 视频与音频取自同一次播放，天然同起同止、时长一致；
- 不需要把整段音频解码成 PCM 进内存（长视频那样会爆内存，这也是拒绝
  「先录 AAC 再 `decodeAudioData` 转码成 MP3」的原因）。

**为什么编码必须放进 Worker**：lamejs 是纯 JS，编码 1 秒音频要占用主线程 20~50 ms，
而画面靠 `requestAnimationFrame` 逐帧画进 canvas，主线程被占用就会掉帧、成片卡顿。
放进 Worker 后主线程只做 PCM 转发（≈12 次/秒、每次 32 KB），画面节奏完全不受影响。

### 4.9.4 失败语义（音频只是附加产物）

`recordAudio()` 是**尽力而为**的：通路准备失败、结果为空一律返回 `null`，
`runTask`（播放 + 主录制）必定且只执行一次；只有主流程自身出错才向上抛。
准备阶段（尚未播放）失败会**安全回退**到 MediaRecorder 候选链；播放期间编码出错则放弃音频产物。
最终结果里 `audio` 字段单独回传 `{ok:true,filename,mime}` 或 `{ok:false,error}`，
**音频失败绝不影响视频的保存结果**，界面如实提示原因（`editor.js` 中视频成功、音频失败时
状态行为中性色而非红色）。

### 4.9.5 新增 / 改动文件

| 文件 | 改动 |
| --- | --- |
| `vendor/lamejs.min.js` | **新增**：本地内置的纯 JS MP3 编码器（唯一第三方代码，LGPL-3.0） |
| `editor/pcm-worklet.js` | **新增**：AudioWorklet，按块采集原声 PCM（处理器名 `yr-pcm-collector`） |
| `editor/mp3-worker.js` | **新增**：Worker，用内置 lamejs 把 PCM 编成 MP3 码流 |
| `editor/audio-export.js` | **新增**：MP3 主通路 + MediaRecorder 候选链探测、偏好读写、`audioFileName()`、`recordAudio()` |
| `editor/exporter.js` | `exportClip` 新增 `opts.exportAudio`；播放与主录制收敛为 `playAndRecord()`；把 `audioContext` 交给音频通路；返回新增 `audio` 字段；新增 `saveAudioFile()`（`uniquify` 另存，不覆盖视频） |
| `editor.html` | 本地引入 `vendor/lamejs.min.js`（位于音频模块之前）；页脚加 `#opt-audio` 勾选项 |
| `editor.js` | 勾选项文案按探测结果显示真实扩展名、偏好读写、导出期间禁用、结果提示合并视频与音频 |
| `editor.css` | 页脚勾选项样式 |
| `scripts/verify_extension.py` | 编辑窗口文件清单 + 「真 MP3 通路」一致性检查；「零第三方依赖」补充内置编码器说明 |

**音频文件名**：与视频同名、仅扩展名不同（`xxx.mp4` → `xxx.mp3`），`conflictAction: 'uniquify'`
（不覆盖任何已有文件，与视频覆盖原文件的行为相互独立）。

**第三方依赖边界**：`vendor/lamejs.min.js` 是全项目唯一的第三方代码，且仅服务于「输出真 MP3」
这一项能力；若日后出现浏览器原生 MP3 编码（`WebCodecs` / `MediaRecorder` 支持 `audio/mpeg`），
移除该文件即可，主通路会自动回到候选链。

---

## 4.10 保存时同时生成字幕（阶段十四）

**目标**：编辑窗口底部新增勾选项「生成 TXT / SRT 字幕」。勾选后，保存视频的同时把
**所选区间**的语音转成 `.srt`（带近似时间码）与 `.txt`（纯文本）两份文件，与视频同名、
另存不覆盖。语言包未安装时弹模态框引导安装。

### 4.10.1 为什么是「端上（本机）识别」

| 方案 | 结论 |
| --- | --- |
| Chrome 默认的 Web Speech API | **走服务端识别**，音频会上传到 Web 服务 → 与本项目「不发任何网络请求」的边界冲突，且不可离线 |
| `processLocally = true`（端上识别） | **采用**：识别在本机完成、语言包装好后可离线、无需新增权限 |
| 调用操作系统自带 STT | 浏览器**没有**任何 API 能拿到 macOS 听写 / Windows 语音 / Live Caption 的文本，不可行 |
| 内置 Whisper（WASM / WebGPU） | 需引入数十~数百 MB 模型资产与推理运行时，直接破坏「零第三方依赖」边界，暂不采用 |

因此本阶段**强制** `recognition.processLocally = true`：若本机不具备端上识别能力，
如实报告不可用并禁用勾选项，**绝不静默回退到云端识别**（`editor/subtitle-export.js`）。

### 4.10.2 音频从哪来：复用导出内核已取出的音轨

导出内核为了重编码画面本来就要把选区实时播放一遍，并已用
`MediaElementAudioSourceNode → MediaStreamDestination` 取出音频轨（阶段十三为 MP3 而建）。
字幕识别直接消费这**同一条音轨**（`recognition.start(audioTrack)`）：

- 不额外播放一遍、不额外等待（导出耗时不变）；
- 不需要把整段音频解码成 PCM 进内存（长视频那样会爆内存）；
- 与视频、音频天然同起同止、时间轴一致。

两条旁路（音频提取、字幕识别）由 `exporter.js` 的 `composeBypasses` 组合嵌套，
保证 `playAndRecord`（起播 + 主录制）**恰好且只执行一次**。

```
composeBypasses([音频旁路, 字幕旁路], playAndRecord)
  = 音频旁路( () => 字幕旁路( () => playAndRecord() ) )
```

### 4.10.3 语言包：检查 → 询问 → 安装 → 复核

`SpeechRecognition.available({langs, processLocally:true})` 返回
`available | downloadable | downloading | unavailable`；`install()` 负责下载。
本阶段的交互闭环：

| 时机 | 行为 |
| --- | --- |
| 勾选勾选项 | 检查语言包；`downloadable` / `downloading` → 弹模态框询问是否下载 |
| 切换识别语言 | 同上重新检查；未就绪则**撤销勾选**（并在状态栏说明原因），不留下必然失败的选择 |
| 点击「保存并替换原文件」 | **再次前置校验**，未就绪则**不进入导出**并说明原因 |

**为什么保存前还要校验一次**：导出要把选区实时播放一遍，代价很高（接近区间实际时长）。
绝不能等录完才发现语言包没装 —— 那等于让用户白等一整轮。

**为什么查询 / 安装都刻意不带 `quality`**：`available()` / `install()` 支持可选的
`quality`（`command | dictation | conversation`），但 `SpeechRecognition` **实例本身没有
任何 `quality` 开关** —— `start()` 只会按默认档（`command`）去取语言包。若用
`quality: 'dictation'` 去查询 / 安装，就会出现「语言包显示已就绪、勾选项也勾上了，而
`start()` 真正需要的默认档模型并未装上」的错配：识别随即以 `language-not-supported`
失败，结果是一个 `.srt` / `.txt` 都产不出来。因此检查与安装一律使用**与识别完全相同的
选项**（`{langs, processLocally:true}`），保证「`available` 成立」等价于「`start()` 能跑起来」。

**为什么以 `available()` 复核而不是信任 `install()` 的返回值**：官方文档对 `install()`
的选项与返回值描述不一致（文档称选项只接受 `langs`，示例却传了 `processLocally` /
`quality`）。因此安装后一律重新查询 `available()`，以它作为唯一事实来源。

**下载反馈（为什么没有百分比 / 网速）**：`SpeechRecognition.install()` 既不提供进度事件，
也不返回已下载字节数与总大小 —— 中间过程对调用方**完全不可见**，唯一的完成通知是最终
resolve 一个布尔值。因此界面**不能也不应**出现百分比或网速（那只能靠伪造），而是把能拿到
的**真实信号**全部摆出来，让用户一眼看出「在下载」而不是「卡死了」
（`editor.js` 的 `openDownloadModal` + `runLangInstall`）：

| 信号 | 来源 | 作用 |
| --- | --- | --- |
| 不确定进度条（往返扫动） | 纯 CSS 动画 | 立刻表明「正在进行」 |
| 阶段指示：检查语言包 → 下载语言包 → 校验可用性 | `available()` 状态流转 | 粗粒度但真实可查的进度 |
| 「已用时 M:SS」每秒走动 | 本地计时（1s 节拍） | 最直观的「没卡死」证据 |
| 「状态复核 N 次（最近 x 秒前）· 浏览器报告：下载中」 | 每 1.5s 一次 `available()` | 证明浏览器仍在响应、且仍报告下载中 |
| 超过 120s 无状态变化 → 停滞提醒 | 本地计时 | 区分「慢」与「挂起」，并给出取消 / 重试出路 |
| 成功态：进度条走满 + 阶段全部打勾 + 「完成」 | 安装后复核 | 明确收尾，不让用户猜 |
| 「取消等待」 | 关闭对话框 | 不阻塞用户：下载无法中止，浏览器会继续完成，完成后写回状态栏 |

原则：**宁可显示「不确定进度 + 真实计时」，也不显示一个编造的百分比** —— 后者在下载
卡住时会误导用户以为「进度停了但在跑」。

### 4.10.4 时间轴：为什么是近似值

Web Speech API 的结果事件**不携带任何音频时间戳**，只有「这句话现在是最终结果」。
因此片段的时间码只能近似：

1. 每条结果**首次出现**（中间结果）的时刻记为该句起点；
2. 该结果**转为最终结果**的时刻记为终点；
3. 拿不到起点时，用「字数 × 语速」兜底估算（汉字 ≈ 4.5 字/秒，拉丁词 ≈ 2.8 词/秒）；
4. 起点夹在「上一句结束」与「终点 − 最短时长」之间，保证时间轴单调、不重叠。

结论：足以支撑一份**可读的 SRT**，但不适合逐字精确对齐（那需要 Whisper 等离线模型）。

### 4.10.5 健壮性设计

| 场景 | 处理 |
| --- | --- |
| 服务未就绪即起播 | 先等 `start` / `audiostart`（上限 1.5s，等不到照常起播），避免漏掉开头第一句 |
| `continuous = true` 仍在静音段自行结束 | 自动续接（间隔 300ms，上限 1000 次），避免整段静音后丢句；续接时保留时间轴原点，重置中间结果起点与结果下标 |
| 收尾时尾部结果滞后 | `stop()` 后继续接受结果并等待 `onend`（上限 8s），**不在 `stop()` 时丢弃结果** |
| 同一条最终结果被重复上报 | 用下标去重（每轮识别下标从 0 重新计数） |
| 致命错误（`not-allowed` / `language-not-supported` …） | 记录原因、停止续接，主流程照常走完，最终如实提示 |
| 静音播放退化（自动播放策略） | 丢弃音频与**字幕**产物 —— 不能凭静音识别出「假字幕」 |
| 个别字幕文件写入失败 | 整体仍算成功，另用 `error` 字段说明哪几个没写成 |
| 能力缺失 / 语言不支持 | 勾选项禁用并给出具体原因，不做无法兑现的承诺 |

### 4.10.6 新增 / 改动文件

| 文件 | 改动 |
| --- | --- |
| `editor/subtitle-export.js` | **新增**：能力探测、语言包查询/安装、采集会话、SRT/TXT 序列化、偏好读写 |
| `editor.html` | 勾选项 `#opt-subtitle` + 语言下拉 `#opt-subtitle-lang` + 语言包模态框 `#lang-modal`；本地引入 `editor/subtitle-export.js`（位于 exporter 之前） |
| `editor/editor.css` | 底栏允许换行、语言下拉与模态框样式 |
| `editor/editor.js` | 勾选 / 换语言 / 保存三处入口的语言包检查与模态框交互；结果提示合并视频 + 音频 + 字幕 |
| `editor/exporter.js` | `exportClip` 新增 `opts.exportSubtitle` / `opts.subtitleLang`；音频与字幕旁路经 `composeBypasses` 组合；新增 `saveSubtitleFile()`；返回新增 `subtitle` 字段 |
| `scripts/verify_extension.py` | 编辑窗口文件清单 + 第 12 节「字幕导出通路」一致性检查 |
| `manifest.json` | 版本号提升（权限与 CSP 均无变化） |

**产物文件名**：与视频同名、仅扩展名不同（`xxx.mp4` → `xxx.srt` / `xxx.txt`），
`conflictAction: 'uniquify'`（不覆盖任何已有文件）。SRT 不写 BOM（部分解析器对 BOM 敏感），
TXT 写 BOM（兼容 Windows 记事本等工具的 UTF-8 识别，避免中文乱码）。

**边界**：不新增权限（`on-device-speech-recognition` 的 Permissions-Policy 默认允许
`self`，扩展页面无需额外声明）；不新增第三方代码；不产生任何网络请求。

### 4.10.7 「真启动」验证：available() 不可靠（实测发现）

实测发现（并在社区对 Chrome ~151 的实测记录中得到印证）：**`available()` 的返回值
与 `start()` 能否真正运行没有必然联系**：

- zh-CN 等非英文语言的端上语言包 `install()` 成功、`available()` 也返回 `available`；
- 但 `processLocally = true` 的 `start()` 实际起不来 —— 要么以 `language-not-supported`
  收场，要么不触发任何事件直接结束。音轨输入（`start(audioTrack)`）与麦克风输入行为一致；
- 端上识别目前只有 **en-US** 能真正离线运行，属 Chrome 侧缺陷，网页无法绕过；
- 对照：不带 `processLocally`（云端模式）时同一台机器、同一种配置可正常进入
  `onaudiostart` —— 这也是本项目明确不采用的回退。

后果是 4.10.3 的前置校验会被骗过：勾选成功、保存前校验通过，用户却白等一整轮导出，
最后只得到「字幕未生成（所选语言的端上识别包无法实际运行…）」。

**修复**：在语言包状态为 `available` 之后、进入任何高代价操作（语言包下载询问 /
裁剪导出）之前，追加**「真启动」验证**（`YRSubtitleExport.verifyStart(lang)`）：
用一条本机合成的**静音音轨**实际 `start()` 一次（不外放、不占麦克风、不发网络请求），
以「能否进入 `onaudiostart`」为唯一事实来源；未进入则按不可用处理并弹模态框说明原因
（含「可切换 English (US) 重试」的出路）。验证结果按语言缓存于页面生命周期内，
不会在每次保存时重复执行。

### 4.10.8 「重装语言包」入口：语言包无法删除（能力边界）

**能力边界**：Web Speech API 的端上识别接口是**只增不减**的 —— 静态方法只有
`available()`（查询）与 `install()`（下载安装语言包），**没有 `uninstall()` /
`remove()`**，也没有查询已安装列表或取消下载的接口（Web Speech API 的
on-device-speech-recognition explainer 中不存在任何删除类方法）。
因此「删除语言包」这件事**扩展与网页都做不到**，只有 Chrome 自己的语言包管理页
（`chrome://settings/accessibility` → 无障碍功能 → 实时字幕 → 管理语言）能够移除。

**结论**：不提供「删除语言包」按钮 —— 那将是一个删不掉任何东西的假按钮，与
4.10.1「绝不静默回退 / 不做无法兑现的承诺」的原则冲突。改为提供两件真实可兑现的事：

| 入口 | 实现 | 语义 |
| --- | --- | --- |
| 「重装语言包」按钮（底栏，语言下拉框右侧） | `YRSubtitleExport.reinstallLang(lang)`：**先丢弃真启动验证缓存**，再 `install()` 重新请求安装，最后**必定**重跑一次 `verifyStart()` | 回答「这门语言现在能不能真正跑起来」，而不只是「Chrome 说它已就绪」；重装结果不再被旧缓存污染 |
| 「打开 Chrome 设置」动作 | `chrome.tabs.create({url: PACK_SETTINGS_URL})`，失败（Chrome 拒绝代开 `chrome://`）时降级为把完整地址写进状态栏供手动粘贴 | 把「彻底删除语言包」交回唯一能做到的 Chrome 侧，不假装扩展能做 |

同时把 4.10.7 那个「端上识别无法启动」的模态框从**死路**改为**可操作**：除「知道了」
外新增「重新下载语言包」，点击即就地重装并重新验证；重装通过则**直接放行**本次
导出/勾选，用户不必再勾一次。`forgetStartCheck()` 单独导出，用于「重装后仍沿用旧判定」
这一缓存过期问题（同一次页面生命周期内语言包被 Chrome 侧移除 / 重下后必须重新判定）。

---

## 4.11 保存后声音裁剪（阶段十五）

**目标**：录制网页声音（MP3 / WAV）保存成功后，**自动在新标签页**打开「声音裁剪」页面，
用与视频裁剪同款的波形 + 左右把手时间条选区间，点「保存并替换原文件」即用裁剪结果覆盖
刚才写进下载目录的那个文件；同时提供「自动裁剪静音」一键去掉首尾静音。

**为什么可以在新标签页「离线」裁剪，而视频必须实时播一遍**：视频裁剪要重编码画面，
只能靠 `canvas.captureStream` + `MediaRecorder` 把选区**实时播一遍**；音频只要 PCM，
而裁剪页为了画波形本来就把整段音频解码成了 `AudioBuffer`，按采样点切片交给已有的编码
Worker 即可 —— 不播放、不等待、不依赖扬声器（静音环境同样可用），选区边界严格按采样点
对齐，不会像实时录制那样漂移。

**新增上下文与职责**（新文件均为扩展自有页面，不注入任何站点）：

| 文件 | 上下文 | 职责 |
| --- | --- | --- |
| `shared/pending-audio.js` | offscreen / audio-trim / popup 共用 | 「待裁剪音频」OPFS 暂存读写（save / load / clear / peek + session 元信息），与 `pending-video.js` 同源方案、互不干扰 |
| `audio-trim.html` | 新标签页 | 头部（文件名 + 覆盖说明）+ 播放控制 + 波形时间条 + 区间/工具栏 + 编码进度 + 底部保存 |
| `audio/audio-trim.css` | 新标签页 | 复用 `editor/editor.css` 的设计体系，只补波形舞台、工具栏、进度与空态配色 |
| `audio/audio-trim.js` | 新标签页 | 装配：读暂存/选文件 → 解码 → 画波形 → 选区间试听 → 编码 → 覆盖保存；`window.close` 被拦截时用 `chrome.tabs.remove` 兜底 |
| `audio/audio-analysis.js` | 新标签页 | 纯计算：20 ms 分辨率包络（峰值 + RMS）、画布竖条聚合、首尾静音检测（门限 + 连续时长 + 余量） |
| `audio/audio-encode.js` | 新标签页 | 离线编码：把 `AudioBuffer` 选区按块投递给 `editor/mp3-worker.js` / `audio/wav-worker.js`（带背压），支持取消 |

**消息链路**：

```
录制完成 → 离屏组装 Blob → AUD_DOWNLOAD_FILE → background 代理下载（uniquify）
  → background: downloads.onChanged(complete) → downloads.search 回查**真实落盘文件名**
  → 下发 AUD_DOWNLOAD_RESULT{ok, savedFilename} → 离屏置 idle 并广播（原逻辑）
  → 离屏 YRPendingAudio.save(Blob, {filename, format, overwrite:true}) → 广播 YR_AUDIO_PENDING{ok}
  → background 在新标签页打开 audio-trim.html（已有同源标签页则只重新加载，避免越开越多）
  → 裁剪页保存 → chrome.downloads.download({ filename: 原文件名, conflictAction:'overwrite' })
```

**覆盖原文件的判定**：只有「录制产生并暂存过」的音频才允许覆盖，且要求**扩展名一致**
（MP3 覆盖 MP3、WAV 覆盖 WAV，不做跨格式改名覆盖）；用户手动选择的本地文件不在下载目录里、
扩展也无权改写任意磁盘文件，因此一律另存为 `<原名>-trim.<ext>`，绝不静默改动原文件。

**与视频裁剪的交互一致性**：把手拖动、点击波形定位、空格播放/暂停、←/→ 微调、
播放到选区末端即停 —— 全部复用同一套 `editor/trim-bar.js` 组件与同一组快捷键口径。

**技术边界**：保存 = **重编码**（MP3 走内置 lamejs，WAV 走 16-bit PCM 自写 RIFF 头），
不是容器级无损切割；MP3 → MP3 会有一次再压缩损耗，因此「未做任何裁剪时保存」会在界面上
如实提示。整段解码占内存约 11 MB/分钟（与视频导出解码同量级），超过 120 MB 的文件会在
载入时提示"正在解码，可能需要数十秒"。

### 4.11.1 音量增强（滑块 · 柔性限幅）

**入口**：裁剪页工具栏「音量增强」按钮 → 展开面板（`#gain-panel`），里面对应一个
`input[type=range]`，按百分比调节（0% = 原声，最高 **+133% ≈ 2.33 倍 ≈ +7.3 dB**，
步长 1%）。面板同时给出：当前百分比、约等于多少 dB、快捷档位（原声 / +25% / +50% /
+100% / +133%，由 `PRESETS` 生成）、以及"这次增强会不会触发限幅"的峰值预估。

**为什么不用"乘一个增益然后硬削波"**：乘完超过 ±1 会被编码器裁成满幅，产生大量奇次
谐波，听感就是破音、发糊、齿音刺耳。这里用**软膝**（soft knee）：
`|x| ≤ 0.9` 完全线性（一个采样都不改），超出部分用 `tanh` 平滑压进 `[0.9, 0.985]`，
曲线在 0.9 处一阶连续（斜率仍为 1）。因此增益不大时是**纯线性提升、零失真**；只在
"本来就贴着满幅"的瞬态上轻微压缩，听感是"更响"而不是"更脏"。

**两个通路，一套算法**（保证"试听听到的"就是"写进文件的"）：

| 通路 | 做法 |
| --- | --- |
| 试听（实时） | `MediaElementSource → GainNode(百分比换算的线性增益) → WaveShaper(软膝曲线，4x 过采样) → destination`；滑块 0% 时**完全不建立**这条链，原播放通路原封不动；`resume()` 在播放前按用户手势唤醒 |
| 保存（离线） | `audio-encode.js` 的 `opts.transform(left, right)` 钩子：编码器在**投递每一块之前**就地处理（先复制到自己的块缓冲，绝不改调用方的 `AudioBuffer`），CPU / 内存都与音频时长无关 |

**职责划分（低耦合）**：

| 模块 | 职责 |
| --- | --- |
| `audio/audio-gain.js` | 纯计算：百分比 ↔ 增益 / dB、`softClip` 软膝、`createProcessor` 逐块处理器、`buildCurve`（WaveShaper 曲线）、`peakInRange` + `plan`（借包络预估峰值与是否限幅）。不认识 DOM、不认识编码、不认识 UI |
| `audio/audio-encode.js` | 只多了一个通用钩子 `opts.transform`（"每块投递前请调我"），不认识"音量增强"这个业务概念；不传钩子时行为与此前完全一致（位精确） |
| `audio/audio-trim.js` | 只做装配：按钮 / 滑块 / 档位 / 峰值提示 → `setGainPercent()` 一处改状态（UI、试听、目标文件名同步），保存时把 `createProcessor(percent)` 交给编码器 |

**边界与诚实性**：
- 保存后**保留**滑块数值、不归零：本页的模型始终是「原始 PCM + 选区 + 增强百分比」，
  而 `S.buffer` 一直是未处理的原始 PCM，同参数再保存一次结果完全一致（幂等），不存在
  "叠加两次"的问题；反过来若归零，用户随后一次保存就会把文件里的增强悄悄抹掉。
- 换文件 / 重新载入时归零：新一段音频不继承上一段的音量（源数据换了，模型才重置）。
- 只作用于**保留区间**（试听本来只播选区；保存也只编码选区）。
- 未裁剪但做了增强时，不再显示"整段重编码（轻微损耗）"提示 —— 此时重编码是用户要的效果。
- 自选本地文件另存时的后缀按实际处理生成：`-trim` / `-boost` / `-trim-boost`。
- 关闭页面时若"裁剪过或增强过但未保存"，仍会二次确认。

---

## 5. 验收方式（任务 20）

1. Chrome 打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」选择 `src/`。
2. 访问任意公开 YouTube 播放页 → 点击图标 → popup 点「打开录制面板」→ 页面右上浮出面板。
3. 按 TODO 阶段七 20.1~20.8 逐项验证（明暗主题、录制裁剪正确性、DPR、切页兜底、全屏跟随、DRM/异常提示、资源释放）。
4. 代码静态自检：对 `src/` 下所有 JS 执行 `node --check`，`manifest.json` 用 `JSON.parse` 校验（见阶段七执行命令）。
5. 遮罩专项：录制开始后页面被半透明遮罩盖住（播放器画面区域除外）、滚轮与快捷键无效、点不到任何按钮；点击「停止并保存」后遮罩立即消失、页面恢复可交互；输出视频中不含遮罩、不含提示文案。
6. 倒计时专项（阶段十一）：点开始后播放器中央出现环形倒计时并逐秒递减；归零后浮层先消失、随即出现录制遮罩，成片首帧不含倒计时；Esc / 卡片「取消」/ 弹窗「取消倒计时」/ 再按快捷键均能回到空闲且不产出文件；设置改为 0 秒时点击后立即开始。
7. 声音裁剪专项（阶段十五）：弹窗录制网页声音（MP3 / WAV 各一次）→ 停止后文件保存成功，并**自动在新标签页**打开「声音裁剪」，波形完整、选区为整段；拖动两端黄色把手区间随之变化、播放只播所选区间；点「自动裁剪静音」后首尾静音被收缩（可「撤销自动裁剪」，换灵敏度档位会按新档重算）；保存后下载目录里的**同一个文件**被覆盖（不新增副本），页面提示"已保存并替换原文件"；关闭标签页后从弹窗「裁剪最近保存的声音」可再次进入；再次录制保存时复用的是同一个标签页（不会越开越多）。
8. 音量增强专项（阶段十六）：点工具栏「音量增强」展开面板 → 拖动滑块（0~133%，步长 1%）时百分比 / dB 读数实时变化、播放中拖动立刻听到音量变化；点快捷档位跳到对应值；面板关闭后按钮上仍显示 `音量增强 +N%`；增强后保存，下载文件音量确实变大且**没有破音 / 沙沙声**（峰值提示为"已接近满幅"时也只听到更响、不刺耳）；状态栏注明"音量 +N% 已写入"，滑块保持在 N%（同参数再保存一次结果不变、不会叠加，也不会把增强抹掉）；切换本地文件后滑块回到 0；未保存就关页会二次确认。
