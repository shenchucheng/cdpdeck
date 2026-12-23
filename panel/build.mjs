import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname);

const result = await build({
  entryPoints: [path.join(root, "src", "app.ts")],
  bundle: true,
  write: false,
  platform: "browser",
  target: "es2022",
  format: "iife",
  minify: true
});

const jsCode = result.outputFiles[0].text;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>CDPDeck 实况面板</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--color-background-primary, #0f172a);
    color: var(--color-text-primary, #e2e8f0);
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    font-size: 12px;
    line-height: 1.4;
  }
  body { display: flex; flex-direction: column; }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 7px 8px;
    background: var(--color-background-secondary, #1e293b);
    border-bottom: 1px solid var(--color-border-primary, rgba(148,163,184,0.22));
    flex-shrink: 0;
    flex-wrap: wrap;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.04em;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--color-background-tertiary, #0f172a);
    color: var(--color-text-secondary, #94a3b8);
    flex-shrink: 0;
  }
  .badge.live { background: rgba(16,185,129,0.16); color: #10b981; }
  .badge.rec { background: rgba(239,68,68,0.18); color: #ef4444; }
  .badge.paused { background: rgba(245,158,11,0.18); color: #f59e0b; }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .badge.live .dot, .badge.rec .dot { animation: pulse 1.2s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
  .group-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 10.5px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--color-background-tertiary, #0f172a);
    border: 1px solid var(--color-border-primary, rgba(148,163,184,0.25));
    color: var(--color-text-primary, #e2e8f0);
    max-width: 118px;
    overflow: hidden;
    flex-shrink: 0;
  }
  .group-pill.hidden { display: none; }
  .group-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; background: #60a5fa; }
  .group-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .color-blue { background: #60a5fa; }
  .color-purple { background: #c084fc; }
  .color-cyan { background: #22d3ee; }
  .color-green { background: #4ade80; }
  .color-pink { background: #f472b6; }
  .color-orange { background: #fb923c; }
  .color-yellow { background: #facc15; }
  .color-red { background: #f87171; }
  .color-grey { background: #94a3b8; }
  select {
    flex: 1 1 90px;
    min-width: 72px;
    background: var(--color-background-primary, #0f172a);
    color: var(--color-text-primary, #e2e8f0);
    border: 1px solid var(--color-border-primary, rgba(148,163,184,0.28));
    border-radius: 6px;
    padding: 3px 6px;
    font-size: 11px;
    outline: none;
  }
  select:focus { border-color: var(--color-ring-primary, #3b82f6); }
  .btn {
    border: 1px solid var(--color-border-primary, rgba(148,163,184,0.28));
    background: var(--color-background-primary, #0f172a);
    color: var(--color-text-primary, #e2e8f0);
    font-size: 11px;
    font-weight: 500;
    padding: 3px 7px;
    border-radius: 6px;
    cursor: pointer;
    flex-shrink: 0;
    white-space: nowrap;
  }
  .btn:hover:not(:disabled) { filter: brightness(1.08); }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-primary {
    border-color: transparent;
    background: #2563eb;
    color: #fff;
    font-weight: 600;
  }
  .btn-takeover-active {
    border-color: transparent;
    background: #0284c7;
    color: #fff;
    font-weight: 600;
  }
  .btn-danger {
    border-color: rgba(239,68,68,0.45);
    color: var(--color-text-danger, #f87171);
  }
  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 9px;
    font-size: 11px;
    background: rgba(37,99,235,0.16);
    color: var(--color-text-info, #60a5fa);
    border-bottom: 1px solid rgba(59,130,246,0.35);
    flex-shrink: 0;
  }
  .banner.hidden { display: none; }
  .stage {
    position: relative;
    flex: 1;
    min-height: 160px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #020617;
    overflow: hidden;
    padding: 4px;
  }
  .stage.takeover {
    box-shadow: inset 0 0 0 2px #3b82f6;
  }
  canvas {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    display: block;
    border-radius: 3px;
    user-select: none;
  }
  .stage.takeover canvas { cursor: crosshair; }
  .overlay {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    background: rgba(2,6,23,0.86);
    color: #94a3b8;
    text-align: center;
    padding: 16px;
    pointer-events: none;
  }
  .overlay.hidden { display: none; }
  .overlay-title { font-size: 13px; font-weight: 600; color: #f1f5f9; }
  .overlay-sub { font-size: 11px; color: #94a3b8; max-width: 280px; }
  .takeover-bar {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 6px 8px;
    background: var(--color-background-secondary, #1e293b);
    border-top: 1px solid rgba(59,130,246,0.4);
    flex-shrink: 0;
  }
  .takeover-bar.hidden { display: none; }
  .takeover-input {
    flex: 1;
    min-width: 0;
    background: var(--color-background-primary, #0f172a);
    color: var(--color-text-primary, #e2e8f0);
    border: 1px solid var(--color-border-primary, rgba(148,163,184,0.32));
    border-radius: 6px;
    padding: 4px 7px;
    font-size: 11.5px;
    outline: none;
  }
  .takeover-input:focus { border-color: #3b82f6; }
  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    background: var(--color-background-secondary, #1e293b);
    border-top: 1px solid var(--color-border-primary, rgba(148,163,184,0.22));
    font-size: 10.5px;
    flex-shrink: 0;
  }
  .url {
    color: var(--color-text-secondary, #94a3b8);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    flex: 1;
  }
  .activity {
    color: var(--color-text-primary, #cbd5e1);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 52%;
    flex-shrink: 0;
  }
  .activity.err { color: var(--color-text-danger, #f87171); }
</style>
</head>
<body>
  <div class="toolbar">
    <div id="statusBadge" class="badge"><span class="dot"></span><span id="statusText">INIT</span></div>
    <div id="groupPill" class="group-pill hidden">
      <span id="groupDot" class="group-dot"></span>
      <span id="groupTitle" class="group-name"></span>
    </div>
    <select id="targetSelect" title="切换跟随模式、标签组或具体标签">
      <option value="auto">自动跟随 AI</option>
    </select>
    <button id="btnTakeover" class="btn btn-primary" title="原地接管当前页面：点击、滚轮、输入文字" disabled>接管</button>
    <button id="btnFocus" class="btn" title="切换到 Chrome 真实标签页" disabled>跳转</button>
    <button id="btnPopup" class="btn" title="弹出独立 Chrome 小窗（支持画中画置顶）">弹窗</button>
    <button id="btnPause" class="btn btn-danger" title="暂停或恢复 AI 控制">暂停</button>
  </div>

  <div id="takeoverBanner" class="banner hidden">
    <span>已接管：可直接点击 / 滚轮操作画面，或在下方输入文字</span>
    <button id="btnBannerReturn" class="btn btn-takeover-active">交还</button>
  </div>

  <div id="stage" class="stage">
    <canvas id="screen" width="960" height="600"></canvas>
    <div id="overlay" class="overlay">
      <div id="overlayTitle" class="overlay-title">正在连接 CDPDeck…</div>
      <div id="overlaySub" class="overlay-sub">后台静默直播，可一键「接管」原地操作页面</div>
    </div>
  </div>

  <div id="takeoverBar" class="takeover-bar hidden">
    <input id="takeoverInput" class="takeover-input" type="text" placeholder="输入文字后点发送（支持中文 / 密码）" />
    <button id="btnSendText" class="btn btn-primary">发送</button>
    <button id="btnKeyEnter" class="btn" title="发送 Enter">↵</button>
    <button id="btnKeyBack" class="btn" title="发送 Backspace">⌫</button>
    <button id="btnKeyEsc" class="btn" title="发送 Escape">Esc</button>
  </div>

  <div class="footer">
    <span id="urlLabel" class="url">尚未锁定页面</span>
    <span id="activityLabel" class="activity"></span>
  </div>

  <script>${jsCode}</script>
</body>
</html>`;

fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "panel.html"), html, "utf8");
console.log(`Built dist/panel.html (${Buffer.byteLength(html, "utf8")} bytes)`);
