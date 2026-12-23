import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from "@modelcontextprotocol/ext-apps";

interface TabItem {
  tabId: number;
  sid: string;
  groupTitle: string;
  color: string;
  title: string;
  url: string;
  windowId: number | null;
  recording: boolean;
}

interface GroupItem {
  sessionId: string;
  title: string;
  color: string;
  tabCount: number;
  firstTabId: number | null;
  windowId: number | null;
}

interface ActivityItem {
  tabId: number | null;
  sid: string | null;
  method: string;
  summary: string;
  ok: boolean;
  ts: number;
}

interface FrameItem {
  seq: number;
  data: string;
  width: number;
  height: number;
  ts: number;
}

interface PanelState {
  connected?: boolean;
  paused?: boolean;
  activeTabId?: number | null;
  tabs?: TabItem[];
  groups?: GroupItem[];
  lastActivity?: ActivityItem | null;
  frameSeq?: number;
  frame?: FrameItem | null;
  error?: string;
}

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const statusBadge = el<HTMLDivElement>("statusBadge");
const statusText = el<HTMLSpanElement>("statusText");
const groupPill = el<HTMLDivElement>("groupPill");
const groupDot = el<HTMLSpanElement>("groupDot");
const groupTitleEl = el<HTMLSpanElement>("groupTitle");
const targetSelect = el<HTMLSelectElement>("targetSelect");
const btnTakeover = el<HTMLButtonElement>("btnTakeover");
const btnFocus = el<HTMLButtonElement>("btnFocus");
const btnPopup = el<HTMLButtonElement>("btnPopup");
const btnPause = el<HTMLButtonElement>("btnPause");
const takeoverBanner = el<HTMLDivElement>("takeoverBanner");
const btnBannerReturn = el<HTMLButtonElement>("btnBannerReturn");
const stage = el<HTMLDivElement>("stage");
const canvas = el<HTMLCanvasElement>("screen");
const ctx = canvas.getContext("2d")!;
const overlay = el<HTMLDivElement>("overlay");
const overlayTitle = el<HTMLDivElement>("overlayTitle");
const overlaySub = el<HTMLDivElement>("overlaySub");
const takeoverBar = el<HTMLDivElement>("takeoverBar");
const takeoverInput = el<HTMLInputElement>("takeoverInput");
const btnSendText = el<HTMLButtonElement>("btnSendText");
const btnKeyEnter = el<HTMLButtonElement>("btnKeyEnter");
const btnKeyBack = el<HTMLButtonElement>("btnKeyBack");
const btnKeyEsc = el<HTMLButtonElement>("btnKeyEsc");
const urlLabel = el<HTMLSpanElement>("urlLabel");
const activityLabel = el<HTMLSpanElement>("activityLabel");

let mode: "auto" | "pin_session" | "pin_tab" = "auto";
let pinnedSid: string | null = null;
let pinnedTabId: number | null = null;
let currentState: PanelState = {};
let activeTab: TabItem | null = null;
let currentRenderedTabId: number | null = null;
let hasFrame = false;
let lastFrameSeq = 0;
let deviceW = 960;
let deviceH = 600;
let takeover = false;
let polling = false;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let disposed = false;
let decoding = false;
let pendingFrame: { tabId: number; frame: FrameItem } | null = null;
let wheelTimer: ReturnType<typeof setTimeout> | null = null;
let wheelAccX = 0;
let wheelAccY = 0;
let wheelPos = { x: 0, y: 0 };

const app = new App({ name: "CDPDeck 实况", version: "0.4.0-dev" }, {});

function drawPlaceholder(title: string, sub: string) {
  const w = canvas.width || 960;
  const h = canvas.height || 600;
  ctx.fillStyle = "#020617";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#1e293b";
  ctx.strokeStyle = "#334155";
  ctx.lineWidth = 2;
  const cw = Math.min(460, w - 64);
  const ch = 128;
  const cx = (w - cw) / 2;
  const cy = (h - ch) / 2;
  ctx.beginPath();
  ctx.roundRect(cx, cy, cw, ch, 14);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#f1f5f9";
  ctx.font = '600 22px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(title, w / 2, cy + 48);
  ctx.fillStyle = "#94a3b8";
  ctx.font = '400 14px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(sub, w / 2, cy + 84);
}

function base64ToBlob(b64: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: "image/jpeg" });
}

function enqueueFrame(tabId: number, frame: FrameItem) {
  pendingFrame = { tabId, frame };
  if (decoding) return;
  void drainFrames();
}

async function drainFrames() {
  decoding = true;
  while (pendingFrame) {
    const item = pendingFrame;
    pendingFrame = null;
    if (!activeTab || item.tabId !== activeTab.tabId) continue;
    let bmp: ImageBitmap | null = null;
    try {
      bmp = await createImageBitmap(base64ToBlob(item.frame.data));
      if (!activeTab || item.tabId !== activeTab.tabId) continue;
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
      }
      ctx.drawImage(bmp, 0, 0);
      deviceW = item.frame.width > 0 ? item.frame.width : bmp.width;
      deviceH = item.frame.height > 0 ? item.frame.height : bmp.height;
      hasFrame = true;
      currentRenderedTabId = item.tabId;
      overlay.classList.add("hidden");
    } catch {
      // ignore corrupted frame
    } finally {
      try { bmp?.close(); } catch {}
    }
  }
  decoding = false;
}

function selectValue(): string {
  if (mode === "pin_tab" && pinnedTabId != null) return `tab:${pinnedTabId}`;
  if (mode === "pin_session" && pinnedSid) return `sid:${pinnedSid}`;
  return "auto";
}

function renderTargetSelect(state: PanelState) {
  const cur = selectValue();
  while (targetSelect.firstChild) targetSelect.removeChild(targetSelect.firstChild);
  const autoOpt = document.createElement("option");
  autoOpt.value = "auto";
  autoOpt.textContent = "自动跟随 AI";
  targetSelect.appendChild(autoOpt);

  for (const g of state.groups || []) {
    const opt = document.createElement("option");
    opt.value = `sid:${g.sessionId}`;
    opt.textContent = `组 · ${g.title} (${g.tabCount})`;
    targetSelect.appendChild(opt);
  }
  for (const t of state.tabs || []) {
    const opt = document.createElement("option");
    opt.value = `tab:${t.tabId}`;
    opt.textContent = `标签 · ${(t.title || `Tab #${t.tabId}`).slice(0, 22)}${t.recording ? " [REC]" : ""}`;
    targetSelect.appendChild(opt);
  }
  const has = Array.from(targetSelect.options).some((o) => o.value === cur);
  targetSelect.value = has ? cur : "auto";
}

function renderActivity(act?: ActivityItem | null, fallbackErr?: string) {
  if (fallbackErr) {
    activityLabel.textContent = fallbackErr;
    activityLabel.classList.add("err");
    return;
  }
  if (!act) {
    activityLabel.textContent = "";
    activityLabel.classList.remove("err");
    return;
  }
  activityLabel.textContent = act.summary || "";
  activityLabel.classList.toggle("err", act.ok === false);
}

function setTakeover(next: boolean) {
  takeover = next && Boolean(activeTab);
  stage.classList.toggle("takeover", takeover);
  takeoverBanner.classList.toggle("hidden", !takeover);
  takeoverBar.classList.toggle("hidden", !takeover);
  btnTakeover.textContent = takeover ? "交还" : "接管";
  btnTakeover.classList.toggle("btn-takeover-active", takeover);
  btnTakeover.classList.toggle("btn-primary", !takeover);
}

function renderState(state: PanelState) {
  currentState = state;
  const activeId = state.activeTabId ?? null;
  const prevTabId = activeTab?.tabId ?? null;
  activeTab = (state.tabs || []).find((t) => t.tabId === activeId) || null;
  if (activeTab?.tabId !== prevTabId) {
    lastFrameSeq = 0;
    currentRenderedTabId = null;
    hasFrame = false;
  }

  statusBadge.classList.remove("live", "rec", "paused");
  if (state.paused) {
    statusBadge.classList.add("paused");
    statusText.textContent = "PAUSED";
    btnPause.textContent = "恢复";
    btnPause.classList.remove("btn-danger");
    btnPause.classList.add("btn-primary");
  } else {
    btnPause.textContent = "暂停";
    btnPause.classList.remove("btn-primary");
    btnPause.classList.add("btn-danger");
    if (activeTab?.recording) {
      statusBadge.classList.add("rec");
      statusText.textContent = "REC";
    } else if (activeTab && state.connected) {
      statusBadge.classList.add("live");
      statusText.textContent = "LIVE";
    } else if (!state.connected) {
      statusText.textContent = "OFFLINE";
    } else {
      statusText.textContent = "IDLE";
    }
  }

  if (activeTab) {
    groupTitleEl.textContent = activeTab.groupTitle || activeTab.sid;
    groupDot.className = `group-dot color-${activeTab.color || "blue"}`;
    groupPill.classList.remove("hidden");
    urlLabel.textContent = activeTab.url || activeTab.title || `Tab #${activeTab.tabId}`;
    urlLabel.title = activeTab.url || "";
  } else {
    groupPill.classList.add("hidden");
    urlLabel.textContent = "尚未锁定页面";
    urlLabel.title = "";
    if (takeover) setTakeover(false);
  }

  btnTakeover.disabled = !activeTab;
  btnFocus.disabled = !activeTab;
  renderTargetSelect(state);

  if (state.paused && !takeover) {
    overlayTitle.textContent = "AI 控制已暂停";
    overlaySub.textContent = "可点「恢复」继续直播，或点「接管」手动操作";
    overlay.classList.remove("hidden");
    drawPlaceholder("AI 控制已暂停", "点击右上角「恢复」继续");
  } else if (!activeTab) {
    overlayTitle.textContent = state.connected ? "等待 AI 操作标签页…" : "等待 Chrome 扩展连接…";
    overlaySub.textContent = "AI 打开网页后这里自动实时显示，可一键「接管」";
    overlay.classList.remove("hidden");
    drawPlaceholder(overlayTitle.textContent, "保持侧边栏打开即可实时跟随");
  } else if (state.frame && state.frame.data && state.frame.seq > lastFrameSeq) {
    lastFrameSeq = state.frame.seq;
    enqueueFrame(activeTab.tabId, state.frame);
  } else if (currentRenderedTabId !== activeTab.tabId && !hasFrame) {
    overlayTitle.textContent = `正在连接「${(activeTab.title || `Tab #${activeTab.tabId}`).slice(0, 22)}」`;
    overlaySub.textContent = "首帧画面到达后自动显示";
    overlay.classList.remove("hidden");
  }

  renderActivity(state.lastActivity, state.error);
}

function applyToolInput(args?: Record<string, unknown>) {
  if (!args) return;
  if (typeof args.tabId === "number" && Number.isFinite(args.tabId)) {
    mode = "pin_tab";
    pinnedTabId = args.tabId;
    pinnedSid = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : null;
  } else if (typeof args.sessionId === "string" && args.sessionId.trim()) {
    mode = "pin_session";
    pinnedSid = args.sessionId.trim();
    pinnedTabId = null;
  }
}

async function callTool<T>(name: string, args: Record<string, unknown>): Promise<T | null> {
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res && typeof res === "object" && "structuredContent" in res && res.structuredContent) {
      return res.structuredContent as T;
    }
    const text = (res as { content?: Array<{ type?: string; text?: string }> })?.content?.[0]?.text;
    if (text) return JSON.parse(text) as T;
  } catch (err) {
    renderActivity(currentState.lastActivity, String((err as Error)?.message || err).slice(0, 48));
  }
  return null;
}

function scheduleNextPoll(delayMs: number) {
  if (disposed) return;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => void pollLoop(), delayMs);
}

async function pollLoop() {
  if (disposed || polling || document.hidden) return;
  polling = true;
  try {
    const st = await callTool<PanelState>("cdpdeck_panel_poll", {
      mode,
      ...(pinnedSid ? { sessionId: pinnedSid } : {}),
      ...(pinnedTabId != null ? { tabId: pinnedTabId } : {}),
      includeFrame: true,
      afterFrameSeq: lastFrameSeq,
      waitMs: 1200,
      keepAliveMs: 6000
    });
    if (st) renderState(st);
  } finally {
    polling = false;
    scheduleNextPoll(currentState.connected ? 120 : 1200);
  }
}

function mapEventToViewport(ev: MouseEvent | WheelEvent): { x: number; y: number } | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const rx = (ev.clientX - rect.left) / rect.width;
  const ry = (ev.clientY - rect.top) / rect.height;
  if (rx < 0 || ry < 0 || rx > 1 || ry > 1) return null;
  return {
    x: Math.round(rx * deviceW),
    y: Math.round(ry * deviceH)
  };
}

async function sendInput(payload: Record<string, unknown>) {
  if (!activeTab) return;
  const res = await callTool<{ ok?: boolean; error?: string }>("cdpdeck_panel_input", {
    tabId: activeTab.tabId,
    ...payload
  });
  if (res && res.ok === false && res.error) {
    renderActivity(currentState.lastActivity, res.error.slice(0, 48));
    return;
  }
  scheduleNextPoll(30);
}

// Register handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  applyToolInput(args as Record<string, unknown>);
};
app.ontoolresult = (result) => {
  const sc = (result as { structuredContent?: PanelState })?.structuredContent;
  if (sc) renderState(sc);
};
app.onhostcontextchanged = (hc) => {
  if (hc.theme) applyDocumentTheme(hc.theme);
  if (hc.styles?.variables) applyHostStyleVariables(hc.styles.variables);
};

// UI bindings
targetSelect.addEventListener("change", () => {
  const val = targetSelect.value;
  if (val.startsWith("tab:")) {
    mode = "pin_tab";
    pinnedTabId = Number(val.slice(4));
    pinnedSid = null;
  } else if (val.startsWith("sid:")) {
    mode = "pin_session";
    pinnedSid = val.slice(4);
    pinnedTabId = null;
  } else {
    mode = "auto";
    pinnedSid = null;
    pinnedTabId = null;
  }
  lastFrameSeq = 0;
  currentRenderedTabId = null;
  hasFrame = false;
  scheduleNextPoll(10);
});

btnTakeover.addEventListener("click", () => setTakeover(!takeover));
btnBannerReturn.addEventListener("click", () => setTakeover(false));

btnFocus.addEventListener("click", async () => {
  if (!activeTab) return;
  await callTool("cdpdeck_panel_control", { action: "focus_tab", tabId: activeTab.tabId });
});

btnPopup.addEventListener("click", async () => {
  await callTool("cdpdeck_panel_control", {
    action: "open_popup",
    ...(activeTab ? { sessionId: activeTab.sid } : pinnedSid ? { sessionId: pinnedSid } : {})
  });
});

btnPause.addEventListener("click", async () => {
  const action = currentState.paused ? "resume" : "pause";
  btnPause.disabled = true;
  try {
    const res = await callTool<{ paused?: boolean }>("cdpdeck_panel_control", { action });
    if (res && typeof res.paused === "boolean") {
      currentState.paused = res.paused;
      renderState(currentState);
    }
  } finally {
    btnPause.disabled = false;
    scheduleNextPoll(60);
  }
});

canvas.addEventListener("click", (ev) => {
  if (!takeover || !activeTab) return;
  const pt = mapEventToViewport(ev);
  if (!pt) return;
  void sendInput({ kind: "click", x: pt.x, y: pt.y, button: "left", clickCount: ev.detail >= 2 ? 2 : 1 });
});

canvas.addEventListener(
  "wheel",
  (ev) => {
    if (!takeover || !activeTab) return;
    const pt = mapEventToViewport(ev);
    if (!pt) return;
    ev.preventDefault();
    wheelPos = pt;
    wheelAccX += ev.deltaX;
    wheelAccY += ev.deltaY;
    if (wheelTimer) return;
    wheelTimer = setTimeout(() => {
      const dx = wheelAccX;
      const dy = wheelAccY;
      wheelAccX = 0;
      wheelAccY = 0;
      wheelTimer = null;
      void sendInput({ kind: "wheel", x: wheelPos.x, y: wheelPos.y, deltaX: dx, deltaY: dy });
    }, 110);
  },
  { passive: false }
);

async function submitTakeoverText() {
  const text = takeoverInput.value;
  if (!text) return;
  takeoverInput.value = "";
  await sendInput({ kind: "text", text });
}

btnSendText.addEventListener("click", () => void submitTakeoverText());
takeoverInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.isComposing) {
    ev.preventDefault();
    void submitTakeoverText();
  }
});
btnKeyEnter.addEventListener("click", () => void sendInput({ kind: "key", key: "Enter" }));
btnKeyBack.addEventListener("click", () => void sendInput({ kind: "key", key: "Backspace" }));
btnKeyEsc.addEventListener("click", () => void sendInput({ kind: "key", key: "Escape" }));

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) scheduleNextPoll(50);
});

drawPlaceholder("CDPDeck 实况面板", "正在连接 Antigravity…");

(async () => {
  try {
    await app.connect();
    const hc = app.getHostContext();
    if (hc?.theme) applyDocumentTheme(hc.theme);
    if (hc?.styles?.variables) applyHostStyleVariables(hc.styles.variables);
  } catch (err) {
    renderActivity(null, `连接失败: ${String((err as Error)?.message || err).slice(0, 40)}`);
  }
  scheduleNextPoll(20);
})();
