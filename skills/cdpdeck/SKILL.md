---
name: cdpdeck
description: "Control the user's daily Chrome browser in the background via the CDPDeck CLI (`cdpdeck`) or MCP server (`browser`) with per-conversation ownership-isolated Tab Groups, logged-in session reuse, zero Chrome remote-debugging prompts, and safe `--stdin --expect-origin` secret input. Use whenever the user asks to open, inspect, click, type, fill, upload, screenshot, record, or automate pages in their daily Chrome browser; do not use for non-browser CLI, git, curl, or pure coding tasks."
---

# CDPDeck

Use the **CDPDeck CLI (`cdpdeck`)** (backed by a persistent background Daemon; optional MCP mode via `install.mjs --mode both`) to control the user's live Chrome browser silently in the background.

> **CLI-First (`~/.local/bin/cdpdeck`, native Rust binary by default)**: connects directly to the persistent Daemon (~45–80ms per step), supports zero-plaintext KeyVault piping via `--stdin` / `--from-env` (with optional `--expect-origin`), writes screenshots cleanly to disk, and keeps context free of MCP tool schemas.

## Core Rules

1. **Full Conversation ID Isolation**:
   - Pass the **full** `Conversation ID` (matching `/^[A-Za-z0-9_-]{1,64}$/`) as `-s <sessionId>` (CLI) or `sessionId` (MCP) on every call. Never truncate it to 4 characters — CDPDeck enforces strict per-session tab ownership.
   - On the first `open` / `tab attach` call of a conversation, also pass `--title` (`sessionTitle`, 2–6 words in the user's language, e.g. `"浏览器调试"`).
2. **Background-First Execution**:
   - Keep `active: false` (default) on `open`.
   - `screenshot` runs in pure background by default (5s timeout → `SCREENSHOT_UNAVAILABLE`). Only pass `--allow-activate` (`allowActivate: true`) if pure background capture times out and visual capture is required.
   - `close` / `close-session` closes `created` tabs and ungroups/releases `attached` tabs without closing user-opened tabs.
3. **CLI Quick Reference (`cdpdeck`)**:
   - **Daemon & Service**: `cdpdeck daemon status|start|stop|restart` (auto-starts on first browser command; `cdpdeck mcp` runs the stdio MCP adapter); `cdpdeck service install|uninstall|status [--keep-running]` manages optional current-user autostart (Windows HKCU Run + silent VBS / macOS LaunchAgent / Linux systemd --user).
   - **Tabs**:
     - `cdpdeck open <url> -s <sid> [--title "标题"] [--active]`
     - `cdpdeck tab list -s <sid> [--all]` / `cdpdeck tab attach <tabId> -s <sid>`
     - `cdpdeck tab close -s <sid> [--tab <id>]` / `cdpdeck tab close-session -s <sid>`
   - **Navigate & Wait**:
     - `cdpdeck goto <url> -s <sid>` (`http:` / `https:` only)
     - `cdpdeck wait -s <sid> (--text "..." | --selector "...") [--timeout 10000]`
   - **Inspect**:
     - `cdpdeck snapshot -s <sid> [--format text|json] [--out FILE] [--max-elements 60] [--offset 0] [--text-limit 2000]`
     - `cdpdeck screenshot -s <sid> [--out FILE] [--full-page] [--allow-activate]` (defaults to `$TMPDIR/cdpdeck-shots/*.png`; inspect with `read_file`)
     - `cdpdeck logs -s <sid> [--type all|console|network] [--level error] [--url-contains api] [--limit 20] [--clear]`
   - **Interact** (positional `<target>` auto-detects `g<N>e<M>`/`@g<N>e<M>` as `ref`, otherwise CSS `selector`):
     - `cdpdeck click <target> -s <sid>` / `cdpdeck hover <target> -s <sid>`
     - `cdpdeck press <Key> -s <sid> [--modifiers Control,Shift]`
     - `cdpdeck select <target> -s <sid> (--value V | --label L)`
     - `cdpdeck scroll <up|down|left|right> -s <sid> [--amount 600]`
     - `cdpdeck fill <target> "<text>" -s <sid> [--enter]` (`fill` = `type --clear`)
     - `cdpdeck type <target> "<text>" -s <sid> [--clear] [--enter]`
     - `cdpdeck upload <target> <file1> [file2...] -s <sid>` (requires `fileUploadEnabled` ON in popup; in WSL→Windows mode `/mnt/<drive>/...` auto-converts to `C:\...` and WSL-internal `/tmp/...` paths are rejected)
   - **JavaScript & Recording**:
     - `cdpdeck eval -s <sid> "<expr>"` (requires `evaluateEnabled` ON in popup)
     - `cdpdeck record start -s <sid> [--format mp4|webm|gif|frames] [--max-duration 180] [--filename demo]`
     - `cdpdeck record status -s <sid>` / `cdpdeck record stop -s <sid>`
   - **Live Monitor Window (per Tab Group, multi-window, auto-closes with group)**:
     - Antigravity side pane: open via **`+` → 「CDPDeck 实况」** or `cdpdeck_panel` (supports in-pane Take Over for click / wheel / text input)
     - Standalone Chrome popup: `cdpdeck monitor open [-s <sid>] [--tab <id>] [--focus]` / `cdpdeck monitor status [-s <sid>]` / `cdpdeck monitor close [-s <sid>]`
4. **Zero-Plaintext Password Input with KeyVault**:
   - Never inject plaintext secrets into tool arguments. Combine KeyVault `exec_with_secrets` (`stdin_secret_ref` or `env_map`) with `cdpdeck type --stdin` (or `--from-env`) **and optional (recommended) `--expect-origin`**:
     ```bash
     # via keyvault exec_with_secrets(stdin_secret_ref="ais_admin.password")
     cdpdeck type g1e5 -s <sid> --stdin --clear --expect-origin https://ais.dev.5codemonkey.com
     ```
   - The extension verifies authoritative `new URL(tab.url).origin === expectOrigin` before typing and aborts with `ORIGIN_MISMATCH` if navigated or phished.
5. **Error Handling & Recovery**:
   - Errors output JSON `{"code","message","retryable"}`:
     - `STALE_REF`: Re-run `snapshot` to obtain fresh `g<gen>e<n>` refs before retrying.
     - `OCCLUDED`: Target element is covered by another element (modal/overlay); dismiss/scroll the blocker or inspect with `snapshot`/`screenshot`.
     - `ORIGIN_MISMATCH`: Current tab origin did not match `--expect-origin` (`expectOrigin`); abort and verify the active page URL.
     - `TAB_NOT_OWNED` / `NO_SESSION_TAB`: Only operate on tabs opened or explicitly attached in this `sessionId`.
     - `ALREADY_RECORDING` / `NOT_RECORDING`: One active recording per tab/session; check `record status` before starting/stopping.
     - `URL_BLOCKED` / `EVALUATE_DISABLED` / `FILE_UPLOAD_DISABLED` / `PAUSED`: Do not retry blindly; inform the user if a toggle or blocked URL prevents the action.
     - `SCREENSHOT_UNAVAILABLE` / `LOAD_TIMEOUT` / `EXTENSION_DISCONNECTED` / `PEER_NOT_READY`: Retryable (`retryable: true`, CLI exit code `3`).
6. **Confirm Sensitive Actions**:
   - Before submitting irreversible forms, sending messages/emails, making purchases, or changing account security settings, confirm explicitly with the user.

## Troubleshooting

- Run `cdpdeck daemon status` to check Daemon PID, version, and Chrome extension connection state; run `cdpdeck daemon restart` after updating server code (no need to restart your IDE/MCP client).
- If calls fail with `EXTENSION_DISCONNECTED` or `PORT_CONFLICT`, verify Chrome is open, the pinned **CDPDeck** extension is enabled (and not paused in its popup), and no stale process occupies the port.
- Per-process logs are written to `logs/cdpdeck-<pid>.log` next to `server/`.
