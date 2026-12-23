# CDPDeck v2 改造设计文档

## 目标与原则
- **目标**：将扩展控制本地 Chrome 的能力收紧到"只有本机已配对的 MCP 进程，只能操作自己会话的标签"；解决半开连接、冷启动、并发与协议边界造成的状态错乱。
- **原则**：
  - 零 npm 依赖（Node ≥ 22，使用内置 `node:http`、`node:crypto`、`node:fs`、全局 `WebSocket`、`node:test`）。
  - 浏览器与服务端协议升级为 `bridgeProtocol: 2`，扩展与服务端必须匹配，拒绝旧版协议并给出明确错误。
  - 扩展纯逻辑模块 `extension/lib/*.js` 保持纯 ES 模块（顶层不访问 `chrome`），支持在 Node 单元测试中直接导入验证。

## 1. 安全收口（P0）
1. **固定扩展 ID**：`tools/gen-key.mjs` 生成 2048-bit RSA 公钥 SPKI DER base64 写入 `extension/manifest.json` 的 `key` 字段并丢弃私钥；`tools/ext-id.mjs` 按 Chrome 算法（`sha256(DER)` 前 16 字节转 hex 后 `0-f` → `a-p`）计算固定扩展 ID，写入 `server/config.json` 的 `allowedExtensionIds`。
2. **WebSocket Upgrade 校验**（`server/auth.mjs` + `server/ws.mjs`）：
   - `Host` 必须为 `127.0.0.1:<port>` 或 `localhost:<port>`；路径仅允许 `/extension` 或 `/peer`。
   - `/extension` 的 `Origin` 必须精确匹配 `chrome-extension://<allowedExtensionId>`；未匹配返回 `403 Forbidden` 并保持已有连接不断开。
   - `/peer` 只要携带任何 `Origin` 头即返回 `403 Forbidden`，防止 CSWSH。
3. **连接级双向 HMAC-SHA256 握手与鉴权**：
   - Leader 在 `/peer` 与 `/extension` 建连后立即下发 `{type:"challenge", role:"leader", nonce, protocol:2}`，双方全程不明文传输安装级 32 字节 hex token。
   - `/peer` 收到 challenge 后生成 `clientNonce`，以 HMAC-SHA256 计算 `proof` 发送 `{type:"auth", role:"peer", protocol:2, clientNonce, proof}`；Leader 使用 `crypto.timingSafeEqual` 校验通过后返回带服务端 `proof` 的 `{type:"auth_ok", protocol:2, proof}`；Peer 校验服务端 `proof` 通过后才进入就绪态。超时（`CDPDECK_AUTH_TIMEOUT_MS`，默认 5000ms）或校验失败关闭（close `4001`）。Peer 客户端未完成双向认证前请求返回 `PEER_NOT_READY`。
   - `/extension` 在 HTTP Upgrade 阶段先校验 `Origin` 精确匹配白名单（不匹配直接返回 HTTP `403 Forbidden`）；升级后收到 challenge，使用 `bridge-config.js`（仅当前用户 Windows DACL 可读）中的配对 token 与 Web Crypto HMAC-SHA256 发送 `{type:"hello", role:"extension", protocol:2, extensionId, version, clientNonce, proof}`；协议不匹配关闭 WebSocket `4002`（`PROTOCOL_MISMATCH`），`extensionId` 与升级 `Origin` 不一致或 proof 校验失败关闭 WebSocket `4001`（`UNAUTHORIZED`）；校验通过后 Leader 替换 `extensionConn` 并返回带服务端 `proof` 的 `{type:"hello_ok", protocol:2, proof}`，扩展校验通过后才接受工具请求。
   - 遇到 `EADDRINUSE` 时以 Peer 身份进行双向认证，3s 内未通过判为 `PORT_CONFLICT` 并每 5s 重试。
4. **会话与标签强归属**（`extension/lib/ownership.js`）：
   - `sessionId` 须匹配 `/^[A-Za-z0-9_-]{1,64}$/`，持久化存储 `cdpdeckOwnership: { tabs, groups }`。
   - 移除按标题查询分组逻辑（无 `findSessionGroupIds` / `tabGroups.query({title})`）；分组标题优先 `sessionTitle`，否则 `Deck·${sid.slice(0,6)}`。
   - 所有带 `tabId` 的操作先经过 `assertOwned(tabId, sid)`，不通过返回 `TAB_NOT_OWNED`；`resolveTabId` 仅从本会话 `tabs` 选 `lastUsed` 最大者，否则 `NO_SESSION_TAB`。
   - 仅 `open` 与 `attach` 可将标签加入会话分组；`attach` 不可抢占他会话已拥有标签（`TAB_NOT_OWNED`）。
   - `close_session` / `close_tab`：对 `origin:"created"` 执行关闭，对 `origin:"attached"` 仅执行 `ungroup` + `debugger.detach` + 清除指示器并从归属表移除（`close_tab` 返回 `{released:true}`）。
5. **URL 策略与敏感数据防护**（`extension/lib/policy.js`）：
   - `assertAllowedUrl` 仅允许 `http:` / `https:`（`about:blank` 仅限未传 url 的 `open`）；`assertTabAllowed` 拒绝 `incognito` 及受限协议（`chrome://`、`file://`、`devtools://`、`chrome-extension://`）。每次操作及 `navigate` 完成后均校验，`URL_BLOCKED`。
   - `redactUrl` 保留 `origin + pathname`，有查询参数时替换为 `?<redacted>`，用于网络日志与 `list_tabs all:true` 输出；`list_tabs` 排除隐身标签。
   - `snapshot` 对 `type=password|hidden` 或 `autocomplete` 含 `one-time-code|cc-|current-password|new-password` 的输入不输出 `value` 也不作 `label`。
   - `evaluateEnabled` 独立配置项默认 `false`（初始化清理旧 `fullCdp`），关闭时返回 `EVALUATE_DISABLED`；expression 上限 20,000 字符。
   - `fileUploadEnabled` 独立配置项默认 `false`，关闭时返回 `FILE_UPLOAD_DISABLED`；`act(action="upload_file")` 校验 1–20 个本地绝对路径（拒绝相对路径、`..` 穿越与 UNC 路径），通过 `DOM.setFileInputFiles` 静默绑定文件并支持 `snapshot` 暴露隐藏 `<input type="file">`（不触发系统文件选择框）。

## 2. 稳定性与协议加固（P1）
1. **RFC 6455 加固**（`server/ws.mjs`）：校验 HTTP 升级头（`Upgrade: websocket`、`Sec-WebSocket-Version: 13`、24 字符 base64 key，否则 400）；强制客户端掩码、RSV=0、合法操作码、控制帧 FIN 且 ≤125 字节、分片顺序（违规 close `1002`）；二进制帧 close `1003`；单消息/分片累积 >16 MiB close `1009`；`TextDecoder('utf-8',{fatal:true})` 失败 close `1007`；发送回压 `writableLength > 32 MiB` 时 `terminate()`；最大连接数 32；每连接最大在途请求 32（`TOO_MANY_REQUESTS`）；JSON 非对象消息丢弃。
2. **心跳判死与带抖动退避**（`extension/lib/backoff.js`、`server/index.mjs`、`extension/background.js`）：Leader 每 `HEARTBEAT_MS` 发送 ping，各端跟踪 `lastSeen`，超过 `DEAD_MS` 主动终止；扩展采用 1s→10s 指数退避加 ±20% 抖动；Peer 断开后等待 500–1500ms 随机延时再重连/竞选。
3. **冷启动对账与并发锁**（`extension/lib/locks.js`）：`ready = init()` 按序加载配置与归属表、对照 `tabs.query({})` / `tabGroups.query({})` 清理失效条目后才 `connectWs()`；`handleCommand` 首行 `await ready`。建组用 `group:${sid}:${windowId}` 锁，单标签操作用 `tab:${tabId}` 锁。
4. **Debugger 与暂停**：`attachPromises` 合并并发 attach，Page/Runtime 失败即 detach 报错，Network 失败记录告警；并发占用报 `DEBUGGER_BUSY`。`enabled=false` 时 `detach` 所有 debugger 并撤掉指示器，`handleCommand` 与 `cdp()` 均检查暂停态并抛 `PAUSED`。
5. **截止时间与取消**（`server/protocol.mjs`）：工具预算 `wait_for`=`min(timeoutMs,25000)+5000`、`navigate`=30000、`open`/`screenshot`=20000、其余=15000；Leader 预算+3000、Peer+2000。传递 `__deadline`；`waitForTabComplete` 区分 `LOAD_TIMEOUT` 与 `TAB_GONE`；支持 `notifications/cancelled` 经 Peer→Leader→扩展下发 `{type:"cancel",id}`，`cdp()` 命中抛 `CANCELLED`。断连立即 reject 对应挂起请求。
6. **快照 Ref 代次与遮挡校验**：每标签维护递增 `gen`，每次快照清除 `[data-agy-ref]` 后重新标记 `g${gen}e${n}`；操作校验格式与代次（`STALE_REF` / `ELEMENT_NOT_FOUND`）；`click`/`hover` 检查 `elementFromPoint` 命中，被遮挡返回 `OCCLUDED`。`maxElements` 默认 60（10–200），`textLimit` 默认 2000（0–8000），支持 `offset` 分页与 `hasMore`。
7. **截图后台优先**：默认纯后台 5s 超时返回 `SCREENSHOT_UNAVAILABLE`（`retryable:true`）；仅 `allowActivate:true` 时临时激活并在未切走时恢复原活动标签；`fullPage` 高度上限 8000 并附带 `{width,height,truncated}`。
8. **MCP 协议与校验**（`server/protocol.mjs` + `server/errors.mjs`）：按 action 运行时校验参数（`INVALID_PARAMS`）；统一结构化错误 `{code,message,retryable}`；支持多协议版本协商 `["2025-06-18","2025-03-26","2024-11-05"]`；坏 JSON 返回 `-32700`、非对象返回 `-32600`；成功输出紧凑 JSON；`get_logs` 默认 limit 20 并支持 `level`/`urlContains` 过滤；工具与文档精确描述 `select_option`/`scroll` 与截图行为。

## 3. 工程与体验（P2）
- **Popup / Content / Manifest**：Popup 全面改用 DOM API + `textContent`、补充 `<label for>`、提示“允许执行任意 JS（evaluate）”、显示实际端口并每 2s 轮询状态；`content.js` 使用封闭 Shadow DOM（`mode:"closed"`）且只显示固定文案 `"AI 控制中"`、颜色白名单校验；`manifest.json` 版本号调整为 `0.1.0`、声明 `minimum_chrome_version:"116"`、移除未使用的 `scripting` 权限。
- **按进程日志**（`server/logger.mjs`）：写 `<LOG_DIR 或 ../logs>/cdpdeck-<pid>.log`，单文件 1MB 轮转，启动保留最近 5 个文件，仅记 reqId/角色/方法/耗时/错误码，不记参数。
- **安装脚本**（`install.sh`）：强制要求 `CDPDECK_TARGET_NAME`；校验 WSL interop 与 Node ≥ 22；重建 `extension/` 与 `server/` 并保留根目录 32 字节 hex `token`（`icacls.exe` 仅当前用户可读）；生成 `server/config.json`、`extension/bridge-config.js` 与 `mcp_config.json`。
- **文档与版本**：`plugin.json`、`manifest.json`、`package.json` 统一 `0.1.0`（尚未正式对外发布前保持 `0.x.y`；`bridgeProtocol: 2` 为独立的传输握手协议号而非产品版本号）；更新 `SKILL.md` 与 `README.md`（含威胁模型）。

## 4. 有意设计取舍（Intentional Trade-offs）
- **焦点模拟按 debugger 会话惰性启用并保持（Sticky Lazy Focus Emulation）**：仅在首次需要后台输入（`click` / `hover` / `type` / `press_key`）或 `screenshot` 时开启 `Emulation.setFocusEmulationEnabled(true)`，并在 debugger detach 或导航重置（`bumpNavGen`）前保持启用、不在每次操作 `finally` 显式关闭（原因：在后台标签上将焦点模拟从 `true` 切回 `false` 后，Chromium 会停止后台合成器帧提交，导致后续纯后台 `Page.captureScreenshot` 挂起超时；副作用：曾交互/截图过的已附着后台标签，在 detach 前页面可能观测到 `document.visibilityState === "visible"` 或 `document.hasFocus()` 为真，而纯只读 `snapshot` / `get_logs` 未触达的标签不受影响）。
- **空闲后台标签截图帧推送阶梯（`direct → dom-nudge`）**：静止后台标签在无新合成器帧时，`Page.captureScreenshot({ fromSurface: true })` 会持续等待新帧提交（即使已有焦点模拟也会在连续捕获时挂起）；因此 `screenshot` 先直接尝试 `1500ms`（`direct`），若超时则在页面短暂注入并立即清理一个带单次随机 nonce 的透明 1px `will-change: transform; transform: translateZ(0)` 元素强制触发合成器提交后重试 `3500ms`（`dom-nudge`），失败后再按 `allowActivate` 决定返回 `SCREENSHOT_UNAVAILABLE` 或短时激活回退。副作用：触发 `dom-nudge` 时，页面上的 `MutationObserver` 会观测到 `[data-cdpdeck-nudge="<nonce>"]` 节点的一次短暂插入与移除。
- **冷启动归属保守清理（`coldBrowserStart` via `chrome.storage.session`）**：冷启动时 `init()` 通过 `chrome.storage.session` 判定浏览器/扩展会话边界（该存储可在 MV3 Service Worker 重启后保留，但在扩展重载、更新或整个浏览器重启后清空）；一旦判定为新边界，则清空旧持久化归属记录。这是有意保守的安全取舍：宁可要求重启浏览器/重载扩展后重新 `open`/`attach`，也杜绝跨浏览器进程数字 `tabId` 复用导致的误认或越权操作。
- **命令执行期文档绑定（In-command Document Binding）**：除 `navigate` 外，所有通过 `withOwnedTab` 进入的命令都会绑定当前 `tabNavGen`；`cdp()` 在每次派发 CDP 命令前重新校验归属、`assertTabAllowed` 与 `tabNavGen`。若操作过程中发生跨文档主框架导航（`Page.frameNavigated` 或 `tabs.onUpdated` `loading` 递增 `tabNavGen`），`cdp()` 会立即以 `STALE_REF` 中止，防止如 `type` 聚焦与插入文本之间落入新页面。
- **已派发 CDP IPC 的不可撤回边界（In-flight `chrome.debugger.sendCommand` IPC）**：扩展侧在派发 `chrome.debugger.sendCommand` 前完成所有取消、截止时间、归属与导航代次校验；但一旦同步 CDP IPC（如 `Runtime.evaluate`）已提交给 Chromium 渲染进程，`chrome.debugger` 扩展 API 不提供单条在途 IPC 的取消原语（唯一可强行中断渲染进程执行的手段是 `chrome.debugger.detach`，但这会销毁当前会话的调试状态与已采集日志）。因此超时/取消时扩展会立即结束等待并释放标签锁，而不强制 detach 整个调试器会话。
- **Chrome Tabs API 非原子操作边界（Non-atomic `chrome.tabs.update` / `tabs.remove` / `tabs.ungroup`）**：由于 Chrome Extensions API 的 `tabs.update(tabId, ...)`、`tabs.remove(tabId)` 与 `tabs.ungroup(tabId)` 均不提供原子 `expectedWindowId` / `expectedGroupId` 前置条件参数，扩展在每次派发前于标签锁内紧邻调用 `tabs.get(tabId)` 校验窗口或分组归属（如 `screenshot(allowActivate=true)` 在激活/恢复前校验 `windowId` 并在返回后检查实际 `Tab.windowId`；`POPUP_CLOSE_GROUP` 与 `releaseAttachedTab` 在移除/退组前紧邻复核 `groupId` 与会话映射）；若用户在最后一次 `tabs.get()` 与浏览器执行单次 `tabs.*` IPC 的微秒间隙手动拖拽标签，该单次 IPC 本身无法由扩展原子拦截，属于 Chrome Tabs API 固有边界。
- **暂停立即冻结所有 AI 浏览器变更（Pause Freeze Invariant）**：用户在扩展弹窗点击暂停后，`pausedFlag` 同步置为真并分离已附着调试器；此后任何 AI 触发的前向或回滚/恢复性质的浏览器变更（含 `tabs.remove` / `tabs.group` / `tabGroups.update` / 截图后自动切回原标签的 `tabs.update`）均不再派发，以确保浏览器在暂停确认后保持完全静止（若 `open_tab` 在暂停前刚创建出标签但尚未完成分组，则保留其 `created` 归属以便用户后续通过弹窗"关闭"或恢复后 `close_session` 清理；用户在弹窗手动点击"关闭"分组属于用户显式操作，不受暂停冻结限制）。

## 5. 后台静默录屏（`record` via `Page.startScreencast`）
- **帧流与端到端背压**：`record(action="start")` 由 Leader 在 `recordingsDir/.tmp-<recordingId>/frames/` 创建临时会话并调用扩展 `record_start`；扩展在已附着标签开启 `Emulation.setFocusEmulationEnabled(true)` 与 `Page.startScreencast`（JPEG），收到 `Page.screencastFrame` 后以单向 WebSocket 消息 `screencast_frame` 推送给 Leader；Leader 串行落盘 JPEG 并记录真实时间戳后回传 `screencast_frame_ack`，扩展再发送 `Page.screencastFrameAck` 给 Chrome，避免内存堆积。
- **格式与零依赖兜底**：`record(action="stop")` 依据相邻帧时间戳差值（限幅 `[0.033s, 5.0s]`）生成 `concat.txt`；若本机存在 `ffmpeg`（`mp4` / `webm` / `gif`），合成对应视频并清理临时帧；若未传 `format="frames"` 但无可用 `ffmpeg`（或编码失败），自动降级输出帧目录 + `manifest.json` + 零依赖离线 `player.html` 回放器。
- **安全与生命周期不变式**：单录制上限 5000 帧 / 250 MiB / 最多 4 路并发、默认 180s（上限 600s）自动停止；录制中扩展徽章切换为红色 `REC`；用户暂停、关闭/释放标签、调试器分离或导航至受限 URL（`chrome://`、`file://` 等）时立即终止录制并安全落盘；录屏捕获原始视口像素，仅在显式调用 `record(action="start")` 时开启。

## 6. 常驻 Daemon + 薄 CLI + `expectOrigin`（`0.3.0-dev`）
- **控制面与执行面分离**：将原 `server/index.mjs` 中的 Leader Hub 抽离为共享 `server/hub.mjs`，由独立守护进程 `server/daemon.mjs` 常驻监听 `127.0.0.1:19222`；`server/cli.mjs` 与可选的薄 MCP 壳（`server/index.mjs` / `cdpdeck mcp`）均通过 `server/peer-client.mjs`（双向 HMAC-SHA256 `/peer`）连入共享 Hub。WSL → Windows 模式下 Daemon 常驻 Windows 侧，Linux CLI 直接经 localhost 转发与 Windows Daemon 通信，免去每次调用跨端拉起 `node.exe` 的冷启动延迟。
- **通用零明文密钥管道（`--stdin` / `--from-env` + `expectOrigin`）**：CDPDeck 不耦合任何特定密钥管理工具；`type --stdin` / `--from-env` 从管道或环境变量读取输入并设 `redactResult: true`（响应不回显输入与长度），且默认强制要求 `--expect-origin`；扩展侧在 `withOwnedTab` 锁内依据可信 `tabs.get(tabId).url` 校验 `origin`，不匹配立即返回 `ORIGIN_MISMATCH`。

## 7. Rust 单二进制后端（`0.3.0-dev`）
- **全功能原生实现**（`rust/src/`）：使用纯粹 Rust 实现 CLI（`cli.rs`）、常驻 Daemon（`daemon.rs`）、WebSocket Hub（`hub.rs`）、MCP stdio/Leader-Peer 故障转移（`mcp.rs`）、RFC 6455（`ws.rs`）、双向 HMAC-SHA256 鉴权（`auth.rs` + `crypto.rs`）、录屏帧流与 `ffconcat`/XSS-safe 离线回放（`recorder.rs`）、用户级自启服务管理（`service.rs`）及 9 个工具的参数/预算校验（`protocol.rs`），通过 `extension/background.js` `protocol=2` 无缝对接。
- **零运行时依赖与双平台产物**：交叉编译输出 Linux ELF（`bin/cdpdeck`）与 Windows PE（`bin/cdpdeck.exe`），单文件体积均小于 1 MB；Daemon 常驻内存由 Node.js ~63 MiB 降至 ~3 MiB。`install.mjs` 与 `install.sh` 支持 `--runtime auto|rust|node`（默认 `auto` 优先 Rust，缺失时回退 Node.js）与 `--service`（注册当前用户级自启：Windows `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` + 静默 `cdpdeck-service.vbs` / macOS `LaunchAgent` / Linux `systemd --user`），并在升级替换 `bin/` 前自动停止运行中的 Daemon 再按需拉起，消除 Windows 文件锁冲突。

## 8. AI 实况小窗（Live Monitor，`extension/monitor.html`）
- **独立弹窗 + 原生画中画置顶**：通过 `chrome.windows.create({ type: "popup", focused: false })` 在屏幕右下角打开不抢焦点的独立小窗；画面通过 `<canvas>` + 单槽帧合并（`createImageBitmap` + `bitmap.close()`）渲染，点击「置顶」后将 `canvas.captureStream(15)` 送入隐藏 `<video>` 并调用 `requestPictureInPicture()` 实现 OS 级全局置顶悬浮小窗。
- **共享 `Page.startScreencast` 引用计数**：与一期 `record` 录屏共用 `rec:<tabId>` 锁和 `screencastTabs`；当录屏启动时若小窗已在推流则自动切换至录屏质量，任一方停止时仅当 `shouldStopScreencast` 确认既无活跃录屏又无小窗订阅才下发 `Page.stopScreencast`。
- **自动跟随与脱敏动作摘要**：`extension/lib/monitor.js`（纯模块，含单测）负责窗口位置计算、目标解析（`auto` / `pin_session` / `pin_tab`）与脱敏动作摘要（绝不输出 `type` 文本、URL 查询参数、`evaluate` 代码或上传文件全路径）。
