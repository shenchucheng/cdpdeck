---
name: cdpdeck
description: "Control the user's daily Chrome browser in the background via the CDPDeck MCP server (browser: tab, act, navigate, wait_for, snapshot, screenshot, get_logs, evaluate, record) with per-conversation ownership-isolated Tab Groups, logged-in session reuse, and zero Chrome remote-debugging prompts. Use whenever the user asks to open, inspect, click, type, scroll, screenshot, record, or automate pages in their daily Chrome browser; do not use for local CLI, git, curl, or pure coding tasks."
---

# CDPDeck

Use the `browser` MCP server (9 tools: `tab`, `act`, `navigate`, `wait_for`, `snapshot`, `screenshot`, `get_logs`, `evaluate`, `record`) to control the user's live Chrome browser silently in the background.

## Core Rules

1. **Full Conversation ID Isolation**:
   - Pass the **full** `Conversation ID` (must match `/^[A-Za-z0-9_-]{1,64}$/`) as `sessionId` on every tool call. Never truncate it to 4 characters — CDPDeck enforces strict per-session tab ownership by `sessionId`.
   - On the first `tab(action="open" | "attach")` call of a conversation, also pass a concise `sessionTitle` (2–6 words in the user's language, e.g. `"浏览器调试"`) for the Chrome Tab Group display name (default falls back to `Deck·<first6>`).
2. **Background-First Execution**:
   - Keep `active: false` (default) on `tab(action="open")`.
   - `screenshot` runs in pure background by default (5s timeout → `SCREENSHOT_UNAVAILABLE`). Only pass `allowActivate: true` if pure background capture times out and visual capture is required.
   - Only `tab(action="open")` and `tab(action="attach")` assign tabs to this session. `tab(action="close")` and `tab(action="close_session")` close `created` tabs and ungroup/release `attached` tabs without closing user-opened tabs.
3. **Standard Interaction Loop & Parameter Contracts**:
   - **Tabs**: `tab(action="open" | "list" | "attach" | "close" | "close_session", sessionId, ...)` — use `all: true` on `list` to discover unowned non-incognito tabs (URLs redacted) before calling `attach`.
   - **Navigation & Wait**: `navigate(sessionId, tabId?, url)` (only `http:` / `https:`) and `wait_for(sessionId, tabId?, text? | selector?, timeoutMs?)` (`timeoutMs` 200–25000).
   - **Inspect**: `snapshot(sessionId, tabId?, maxElements?, offset?, textLimit?)` returns generation-scoped refs (`g1e1`, `g1e2`, ...) with password/OTP/card inputs redacted; `screenshot(sessionId, tabId?, fullPage?, allowActivate?)`; `get_logs(sessionId, tabId?, type?, level?, urlContains?, limit?, clear?)` (logs captured since debugger attach, URLs redacted).
   - **Interact (`act`)**: `click`, `hover`, and `press_key` dispatch trusted CDP input; `type`, `select_option`, and `scroll` run atomic page DOM scripts (use `press_key` when a page requires trusted keyboard events); `upload_file` sets local files on `<input type="file">` (including hidden `display: none` inputs) via CDP `DOM.setFileInputFiles`:
     - `click` / `hover`: `ref` (from latest `snapshot`) or CSS `selector`
     - `type`: (`ref` or `selector`) + (`text` or `pressEnter: true`), optional `clear`
     - `press_key`: `key` (required) + optional `modifiers`
     - `select_option`: (`ref` or `selector`) + (`value` or `label`)
     - `scroll`: `direction` (`"up" | "down" | "left" | "right"`, required) + optional `amount`
     - `upload_file`: (`ref` or `selector`) + `files` (1–20 absolute local paths, e.g. Windows `C:\Users\...\file.csv` in WSL→Windows mode or POSIX `/path/to/file.csv`; disabled by default, requires "允许静默上传本地文件（upload_file）" enabled in extension popup)
   - **JavaScript**: `evaluate(sessionId, tabId?, expression)` (disabled by default; requires "允许执行任意 JS（evaluate）" enabled in extension popup).
   - **Record (Video-only)**: `record(action="start" | "stop" | "status", sessionId, tabId?, format?, maxWidth?, maxHeight?, quality?, everyNthFrame?, maxDurationSec?, filename?)` captures background viewport frames via `Page.startScreencast` (no audio; extension icon badge switches to red `REC`; `stop` saves MP4/WebM/GIF via `ffmpeg` or falls back to raw JPEG frames + offline `player.html`).
4. **Error Handling & Recovery**:
   - Tool errors return JSON `{"code","message","retryable"}`:
     - `STALE_REF`: Re-run `snapshot` to obtain fresh `g<gen>e<n>` refs before retrying.
     - `OCCLUDED`: Target element is covered by another element (modal/overlay); dismiss/scroll the blocker or inspect with `snapshot`/`screenshot`.
     - `TAB_NOT_OWNED` / `NO_SESSION_TAB`: Only operate on tabs opened or explicitly attached in this `sessionId`.
     - `ALREADY_RECORDING` / `NOT_RECORDING`: One active recording per tab/session; check `record(action="status")` before starting/stopping.
     - `URL_BLOCKED` / `EVALUATE_DISABLED` / `FILE_UPLOAD_DISABLED` / `PAUSED`: Do not retry blindly; inform the user if a toggle or blocked URL prevents the action.
     - `SCREENSHOT_UNAVAILABLE` / `LOAD_TIMEOUT` / `EXTENSION_DISCONNECTED` / `PEER_NOT_READY`: Retryable (`retryable: true`).
5. **Confirm Sensitive Actions**:
   - Before submitting irreversible forms, sending messages/emails, making purchases, or changing account security settings, confirm explicitly with the user.

## Troubleshooting

- If calls fail with `EXTENSION_DISCONNECTED` or `PORT_CONFLICT`, verify Chrome is open, the pinned **CDPDeck** extension is enabled (and not paused in its popup), and no stale process occupies the port.
- Per-process logs on Windows are written to `logs/cdpdeck-<pid>.log` next to `server/`.
