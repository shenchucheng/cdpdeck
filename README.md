# CDPDeck

> 让 AI 智能体**复用你日常 Chrome 的登录态**，在**后台静默操作网页**、按对话严格隔离标签组，且**无需开启 `--remote-debugging-port`、不弹远程调试警告、不抢前台焦点**。

CDPDeck 是一个零外部依赖、跨平台的 **Chrome MV3 扩展 + 本地 MCP Server**，适配 Antigravity、Claude Code、Cursor、Codex、Gemini CLI 等所有支持 MCP 协议的 AI 客户端，支持 **macOS / 原生 Linux / 原生 Windows / WSL → Windows Chrome**。

---

## 为什么做 CDPDeck？

| 常见方案 | 典型痛点 | CDPDeck 的解法 |
|---|---|---|
| Playwright / Puppeteer / Headless 浏览器 | 空白环境无登录态，内网/飞书/SSO 每次都要重新登录，容易触发风控 | 直接复用你**日常 Chrome** 的真实会话与 Cookie |
| Chrome `--remote-debugging-port` | 需要专门参数重启浏览器，暴露全局调试端口，所有对话共享全部标签页 | 通过 Chrome MV3 扩展按需附着 `chrome.debugger`，无需重启或额外启动参数 |
| 普通桌面/前端自动化 | 操作时频繁切窗、抢鼠标焦点，打断正常办公 | **后台优先**：点击、输入、截图、查日志默认在后台标签完成，不打断当前窗口 |
| 多对话并发操作浏览器 | 多个 AI 会话互相误关、误操作对方的标签页 | 按 `sessionId` 划分独立彩色 **Tab Group** + 持久化归属隔离；`close_session` 仅关 AI 新建页，保留用户已有页 |

### 核心特性
- **零外部依赖**：默认采用单一 Rust 静态二进制（`bin/cdpdeck` / `bin/cdpdeck.exe`，< 1 MB、常驻 Daemon 仅 ~3 MB 内存），同时保留零依赖 Node.js（≥ 22）实现作为兜底回退（`--runtime auto|rust|node`）。
- **多客户端共享同一 Chrome**：本地 Bridge 自动采用 **Leader / Peer** 架构，多个 AI 客户端可同时连接，Leader 退出时 Peer 5 秒内自动接管。
- **默认安全收口**：固定扩展 ID 白名单、本地回环 WebSocket 双向 HMAC-SHA256 认证与 `Origin` 校验、`evaluate` 默认关闭、自动拦截 `chrome://`/`file://`/隐身标签，并在快照与日志中自动脱敏密码与 URL 查询参数。
- **随时一键接管**：点击 Chrome 工具栏扩展图标可一键**暂停**（立即冻结所有 AI 变更并分离调试器）、管理各会话分组或按需开关 `evaluate`。

---

## 工作原理与项目结构

```text
cdpdeck CLI (Rust 单二进制或 cli.mjs) ──┐
                                        ├──► ws://127.0.0.1:19222/peer
可选 MCP 壳 (cdpdeck mcp / index.mjs) ───┘             │
                                                      ▼
                                 常驻 Daemon (cdpdeck daemon run / daemon.mjs)
                                 鉴权路由 + 录屏帧流/ffmpeg + 脱敏日志
                                                      │ ws://.../extension (protocol=2)
                                                      ▼
                                 Chrome MV3 扩展 (extension/background.js)
                                 ├─ 按 sessionId 隔离 Tab Group 与归属存储
                                 ├─ 按需附着 chrome.debugger + expectOrigin 校验
                                 └─ Popup 面板 (状态徽章 / 一键暂停 / 录屏与开关控制)
```

### 目录结构

| 路径 | 说明 |
|---|---|
| `rust/` & `bin/` | Rust 单二进制后端源码及预编译产物（`bin/cdpdeck` Linux ELF 与 `bin/cdpdeck.exe` Windows PE），内置 `cli`、`daemon`、`hub`、`mcp`、`recorder`、`ws`、`auth` |
| `server/` | 零依赖 Node.js 回退后端（`--runtime node` 时使用）及测试基线 |
| `extension/` | Chrome MV3 扩展源码（`background.js`、`content.js`、`popup.html`/`popup.js`、`manifest.json` 及 `lib/` 归属/锁/策略/退避模块） |
| `install.mjs` / `install.sh` | 跨平台安装器（默认 `--mode cli`，支持 `--mode cli\|both\|mcp`、`--runtime auto\|rust\|node`、`--service`，安装 `cdpdeck` 命令、配对 `token` 与可选用户级自启服务；支持热升级防锁） |
| `skills/cdpdeck/` | 配套 Agent Skill 说明文档（`SKILL.md`） |
| `tools/` | 固定扩展 ID 派生与公钥工具（`ext-id.mjs`、`gen-key.mjs`） |
| `tests/` & `evals/` | 自动化单元测试（`npm test`）与隔离真机 Chrome Live E2E 测试套件（`npm run test:e2e`） |
| `docs/DESIGN.md` | 完整架构设计、安全边界与有意设计取舍文档 |

---

## 一、让 AI 智能体一键安装（推荐）

最简单的方式是**直接把下面这段话发给你的 AI 编程助手**（Antigravity / Claude Code / Cursor / Codex / Gemini CLI）：

```text
请帮我安装并配置 CDPDeck（仓库地址：https://github.com/shenchucheng/cdpdeck.git），严格按照仓库 README.md 中的「AI Agent 安装协议」执行。
```

### AI Agent 安装协议（给智能体执行）

如果你是正在为用户安装 CDPDeck 的 AI 智能体，请按以下 5 步执行：

1. **检查环境**：确认存在 **Node.js ≥ 22**（`node -v`）；若在 WSL 中且需要控制 Windows 宿主机 Chrome，确认 Windows 侧 Node.js ≥ 22（默认 `/mnt/c/Program Files/nodejs/node.exe -v`）。
2. **获取代码**：
   - 若当前客户端为 **Antigravity**：优先克隆（或同步）到插件目录 `~/.gemini/config/plugins/cdpdeck`（也可克隆到 `~/projects/cdpdeck` 后同步至插件目录）。
   - 若为其他 MCP 客户端（Claude Code / Cursor / Codex / Gemini CLI）：克隆到 `~/projects/cdpdeck`（Windows 下 `%USERPROFILE%\projects\cdpdeck`）。
3. **运行跨平台安装脚本（机器可读输出）**：
   ```bash
   node install.mjs --json
   ```
   - 该命令会自动识别 **macOS / 原生 Linux / 原生 Windows / WSL → Windows Chrome**，生成受当前用户独占权限保护的 32 字节配对 `token`，部署 `extension/`、`bin/` 与 `server/`，并默认采用纯 **CLI + 常驻 Daemon** 模式（安装 `~/.local/bin/cdpdeck`，零 MCP 上下文 Token 占用）。
   - 返回 JSON 包含 `platform`、`mode`（默认 `cli`）、`extensionDir`、`cliBin`、`port` 与 `extensionId`（固定为 `mmdegpmpnimlccajofokjlammaegafpo`）。
   - 如需自定义端口（默认 `19222`）、部署目录名（默认 `cdpdeck`）、安装模式或运行时，可传 `--port <port>` / `--target <name>` / `--mode cli|both|mcp` / `--runtime auto|rust|node` / `--service`（默认 `cli`；若需要 `mcp_config.json`，可传 `--mode both` 或 `--mode mcp`；`--service` 额外注册当前用户级开机常驻 Daemon）；在 WSL 中若希望控制 Linux 本机 Chrome 而非 Windows Chrome，传 `--native`。
4. **按需启用客户端接入**：
   - **默认 CLI 模式（推荐）**：`~/.local/bin/cdpdeck` 与配套 `skills/cdpdeck/SKILL.md` 已就绪，直接在对话或终端调用 `cdpdeck` 即可，无需额外配置或重启 MCP 客户端。
   - **若显式传了 `--mode both` / `--mode mcp`**：
     - **Antigravity**：已在 `~/.gemini/config/plugins/cdpdeck/mcp_config.json` 自动生成，启用/重载 `cdpdeck` 插件即可。
     - **其他无 Bash 客户端**（Claude Desktop 等）：将返回 JSON 中的 `mcpServer` 写入对应客户端的 MCP 配置文件，例如：
       ```json
       {
         "mcpServers": {
           "cdpdeck": {
             "command": "<mcpServer.command>",
             "args": ["<mcpServer.args[0]>"]
           }
         }
       }
       ```
5. **引导用户完成 Chrome 扩展加载并验通**：
   - 告诉用户打开 Chrome → 访问 `chrome://extensions/` → 打开右上角 **开发者模式** → 点击 **加载未打包的扩展程序** → 选择 JSON 返回的 `extensionDir` 路径（例如 `C:\Users\<USER>\cdpdeck\extension` 或 `~/cdpdeck/extension`）。
   - 确认 Chrome 工具栏上的 CDPDeck 图标显示绿色 **`ON`** 徽章。
   - 提示用户重启/刷新 MCP 客户端（如需），然后调用一次 `tab(action="list", sessionId="verify")` 确认返回 `{"tabs":[]}` 即安装成功。

---

## 二、手动安装（全平台通用）

### 前置要求
- **Chrome ≥ 116**
- **Node.js ≥ 22**（WSL 场景需 Windows 侧安装 Node.js ≥ 22）

### 3 步完成安装

```bash
# 1. 克隆仓库
git clone https://github.com/shenchucheng/cdpdeck.git ~/projects/cdpdeck
cd ~/projects/cdpdeck

# 2. 运行跨平台安装器（自动识别 macOS / Linux / Windows / WSL）
node install.mjs
```

3. **在 Chrome 中加载扩展**：
   - 打开 `chrome://extensions/` → 开启 **开发者模式** → 点击 **加载未打包的扩展程序** → 选择终端打印出来的 `extension` 目录（例如 `~/cdpdeck/extension` 或 `C:\Users\<USER>\cdpdeck\extension`）。
   - 安装完成后可直接在终端或 AI 助手中使用 `cdpdeck` CLI；若需要接入 MCP 客户端，改用 `node install.mjs --mode both` 生成 `mcp_config.json` 后重启客户端即可。

> 兼容说明：原有的 WSL 专用脚本 `CDPDECK_TARGET_NAME=cdpdeck bash install.sh` 依然保留，`node install.mjs` 在 WSL 环境下会自动调用它。

---

## 三、日常使用指南

### 1. 工具栏状态与弹窗控制
点击 Chrome 右上角的 **CDPDeck 图标** 可随时接管或管理：
- **状态徽章**：绿色 **`ON`** 表示已连上本地 MCP 桥接；红色 **`REC`** 表示正在后台录制标签页画面；灰色表示未连接或已暂停。
- **启用 / 暂停开关**：点击暂停会**立即冻结**所有 AI 浏览器操作、停止所有进行中的录屏并分离已附着调试器，直到你手动恢复。
- **允许执行任意 JS（`evaluate`）**：默认**关闭**，仅在确需页面内执行自定义脚本时手动开启。
- **允许静默上传本地文件（`upload_file`）**：默认**关闭**，开启后可在后台静默向 `<input type="file">`（含隐藏上传控件）注入本地文件路径，不弹系统文件选择框。
- **实况小窗（Live Monitor）**：
  - **Antigravity 右侧边栏面板（推荐，类似 ChatGPT Agent）**：点击侧边栏 `+` → **「CDPDeck 实况」**（由超轻量 `cdpdeck panel-mcp` 提供，仅暴露 1 个模型工具 `cdpdeck_panel`，其余浏览器操作继续走 CLI），支持实时推流与一键 **「接管（Take Over）」** 原地点击/滚轮/输入文字；
  - **Chrome 独立小窗（支持多窗并行）**：按标签组（`sessionId`）一对一绑定，分组关闭时自动关闭对应小窗（不传 `-s` 仍可开全局自动跟随小窗）；可点顶部 **「实况小窗」** / 分组行 **「实况」**，或运行 `cdpdeck monitor open [-s <sid>] [--focus]`、`cdpdeck monitor status [-s <sid>]`、`cdpdeck monitor close [-s <sid>]`；支持一键 **「置顶」**（原生画中画 PiP，Chrome 全局同时仅允许 1 个画中画浮窗）、一键 **「跳转」** 接管与一键 **「暂停」**。
- **正在录制列表**（录制时显示）：展示当前录制标签、已捕获帧数与时长，支持一键 **停止录屏**（与实况小窗共享 `Page.startScreencast`，互不冲突）。
- **活跃对话分组列表**：每个 AI 对话对应一行，支持一键 **实况**、**查看**（聚焦该分组）或 **关闭**（关闭 AI 创建的标签页，已附着的个人标签页仅退组不关闭）。

### 2. 常见对话指令示例
安装完成后，在对话中直接用自然语言让 AI 操作浏览器即可：
- 「用 cdpdeck 后台打开 `https://example.com` 并截图看看页面状态」
- 「接管我当前打开的飞书文档标签页，提取里面的正文内容」
- 「在页面上填写表单并提交，然后用 `get_logs` 检查有没有接口报错」
- 「任务做完了，关闭这次对话打开的标签组」

### 3. 提供的 9 个 MCP 工具

| 工具 | 作用 |
|---|---|
| `tab` | `open` / `attach` / `list` / `close` / `close_session` 标签页与会话分组管理 |
| `navigate` | 页面 URL 导航（`http:` / `https:`） |
| `snapshot` | 获取页面精简无障碍树与稳定元素引用（`g<N>e<M>`），自动脱敏密码与敏感字段 |
| `act` | `click` / `hover` / `type` / `press_key` / `select_option` / `scroll` / `upload_file` 后台交互与静默本地文件上传 |
| `wait_for` | 等待元素、文本、URL 变化或页面空闲 |
| `screenshot` | 后台优先截图（支持 `fullPage`，默认不抢焦点） |
| `get_logs` | 采集控制台日志与网络请求记录（自动脱敏 URL 查询参数） |
| `evaluate` | 在页面执行只读/自定义 JS（默认关闭，需在扩展弹窗中手动开启） |
| `record` | `start` / `stop` / `status` 后台标签页静默录屏（纯画面无音频，支持 `mp4` / `webm` / `gif` / 离线 HTML 帧回放） |

### 4. CLI 快捷模式与 KeyVault 零明文配合
安装后可在终端直接调用 `cdpdeck`（首次运行自动在后台拉起常驻 Daemon，`cdpdeck mcp` 可作为 MCP stdio 入口）：
```bash
cdpdeck daemon status
cdpdeck service install    # 可选：注册当前用户级开机自启服务（卸载用 cdpdeck service uninstall）
cdpdeck open https://example.com -s demo --title "调试"
cdpdeck snapshot -s demo --format text
cdpdeck click g1e3 -s demo
cdpdeck fill g1e4 "hello" --enter -s demo
# 从 stdin 注入密钥并强制校验当前页面真实 Origin（防钓鱼与提示词注入）
cdpdeck type g1e5 -s demo --stdin --clear --expect-origin https://example.com
cdpdeck screenshot -s demo
```

---

## 四、常见问题排查

- **扩展弹窗显示“未连接”**：
  1. 确认 MCP 客户端已重启并成功加载了 CDPDeck 配置（至少拉起过一次 `server/index.mjs`）。
  2. 浏览器访问 `http://127.0.0.1:19222/`，正常应返回 `{"ok":true,"service":"cdpdeck","protocol":2}`。
  3. 确认扩展 ID 为固定值 `mmdegpmpnimlccajofokjlammaegafpo`（如果是从旧版 1.0.0 升级，请先在 `chrome://extensions/` 移除旧扩展再重新加载）。
- **端口 `19222` 被占用**：重跑 `node install.mjs --port 19333` 并在 `chrome://extensions/` 点击刷新扩展。
- **升级版本**：`git pull` 后重新运行 `node install.mjs`，在 `chrome://extensions/` 点击扩展卡片上的刷新按钮即可（配对 `token` 会自动保留）。
- **开发者运行测试**：
  ```bash
  npm test
  npm run test:rust
  npm run test:e2e
  CDPDECK_BIN=./bin/cdpdeck npm run test:e2e
  ```

---

## 五、安全模型（Threat Model）

CDPDeck 防护以下威胁：
- **恶意网页跨站 WebSocket 劫持（CSWSH）**：严格校验 `Host` 与 `Origin`，`/peer` 拒绝任何带 `Origin` 的浏览器连接。
- **未授权扩展接入**：通过 `manifest.json` 固定公钥派生扩展 ID，桥接端仅放行白名单 ID + 双向 HMAC-SHA256 配对握手。
- **跨会话串扰与凭据误泄**：基于 `sessionId` 串行锁与持久化归属隔离；默认拦截 `chrome://`、`file://`、`devtools://` 与隐身标签；自动脱敏密码/OTP/敏感字段与网络请求查询参数。

由于 CDPDeck 以当前操作系统用户身份在本地运行，**同一本机用户下已拥有文件系统读权限或系统调试权限的其他恶意进程**不在防护范围内。

---

## 六、开源协议

本项目基于 [MIT License](./LICENSE) 开源。
