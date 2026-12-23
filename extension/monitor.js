const statusBadge = document.getElementById("statusBadge");
const statusText = document.getElementById("statusText");
const groupPill = document.getElementById("groupPill");
const groupDot = document.getElementById("groupDot");
const groupTitleEl = document.getElementById("groupTitle");
const targetSelect = document.getElementById("targetSelect");
const btnPip = document.getElementById("btnPip");
const btnFocus = document.getElementById("btnFocus");
const btnPause = document.getElementById("btnPause");
const canvas = document.getElementById("screen");
const ctx = canvas.getContext("2d");
const overlay = document.getElementById("overlay");
const overlayTitle = document.getElementById("overlayTitle");
const overlaySub = document.getElementById("overlaySub");
const urlLabel = document.getElementById("urlLabel");
const activityLabel = document.getElementById("activityLabel");
const pipVideo = document.getElementById("pipVideo");

let port = null;
let reconnectTimer = null;
let currentState = null;
let activeTabInfo = null;
let hasFrameForCurrentTab = false;
let currentRenderedTabId = null;
let pipStream = null;

// Single-slot frame coalescing prevents decode backlog and keeps memory bounded.
let decoding = false;
let pendingFrame = null;

function parseInitialConfig() {
  const hash = String(window.location.hash || "").replace(/^#/, "");
  const params = new URLSearchParams(hash);
  const rawTab = params.get("tab");
  const rawSid = params.get("sid");
  const boundSid = rawSid && rawSid.trim() ? rawSid.trim() : null;
  const pinnedTabId = rawTab && /^\d+$/.test(rawTab) ? Number(rawTab) : null;
  if (pinnedTabId != null) {
    return {
      key: boundSid ? `sid:${boundSid}` : "auto",
      boundSid,
      mode: "pin_tab",
      pinnedTabId,
      pinnedSid: boundSid
    };
  }
  if (boundSid) {
    return {
      key: `sid:${boundSid}`,
      boundSid,
      mode: "pin_session",
      pinnedSid: boundSid,
      pinnedTabId: null
    };
  }
  return { key: "auto", boundSid: null, mode: "auto", pinnedSid: null, pinnedTabId: null };
}

const initialConfig = parseInitialConfig();
const boundSid = initialConfig.boundSid;
let desiredConfig = { ...initialConfig };

function drawPlaceholderCard(title, sub) {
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

function base64ToBlob(b64, mime = "image/jpeg") {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function enqueueFrame(msg) {
  if (!currentState || msg.tabId !== currentState.activeTabId) return;
  pendingFrame = msg;
  if (decoding) return;
  void drainFrameQueue();
}

async function drainFrameQueue() {
  decoding = true;
  while (pendingFrame) {
    const frame = pendingFrame;
    pendingFrame = null;
    if (!currentState || frame.tabId !== currentState.activeTabId) continue;
    let bitmap = null;
    try {
      const blob = base64ToBlob(frame.data, "image/jpeg");
      bitmap = await createImageBitmap(blob);
      if (!currentState || frame.tabId !== currentState.activeTabId) continue;
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      ctx.drawImage(bitmap, 0, 0);
      hasFrameForCurrentTab = true;
      currentRenderedTabId = frame.tabId;
      overlay.classList.add("hidden");
    } catch {
      // ignore corrupted single frame
    } finally {
      try {
        bitmap?.close();
      } catch {
        // ignore
      }
    }
  }
  decoding = false;
}

function selectValueForConfig(cfg) {
  if (cfg.mode === "pin_tab" && cfg.pinnedTabId != null) return `tab:${cfg.pinnedTabId}`;
  if (cfg.mode === "pin_session" && cfg.pinnedSid) return `sid:${cfg.pinnedSid}`;
  return "auto";
}

function renderTargetSelect(state) {
  const currentVal = selectValueForConfig(desiredConfig);
  while (targetSelect.firstChild) targetSelect.removeChild(targetSelect.firstChild);

  if (boundSid) {
    const groupAutoOpt = document.createElement("option");
    groupAutoOpt.value = `sid:${boundSid}`;
    groupAutoOpt.textContent = "本组自动跟随";
    targetSelect.appendChild(groupAutoOpt);

    for (const t of state.tabs || []) {
      const opt = document.createElement("option");
      opt.value = `tab:${t.tabId}`;
      const shortTitle = (t.title || `Tab #${t.tabId}`).slice(0, 26);
      opt.textContent = `标签 · ${shortTitle}${t.recording ? " [REC]" : ""}`;
      targetSelect.appendChild(opt);
    }

    const hasVal = Array.from(targetSelect.options).some((o) => o.value === currentVal);
    targetSelect.value = hasVal ? currentVal : `sid:${boundSid}`;
    return;
  }

  const autoOpt = document.createElement("option");
  autoOpt.value = "auto";
  autoOpt.textContent = "自动跟随 AI";
  targetSelect.appendChild(autoOpt);

  for (const g of state.groups || []) {
    const opt = document.createElement("option");
    opt.value = `sid:${g.sessionId}`;
    opt.textContent = `会话 · ${g.title} (${g.tabCount})`;
    targetSelect.appendChild(opt);
  }
  for (const t of state.tabs || []) {
    const opt = document.createElement("option");
    opt.value = `tab:${t.tabId}`;
    const shortTitle = (t.title || `Tab #${t.tabId}`).slice(0, 26);
    opt.textContent = `标签 · ${shortTitle}${t.recording ? " [REC]" : ""}`;
    targetSelect.appendChild(opt);
  }

  const hasVal = Array.from(targetSelect.options).some((o) => o.value === currentVal);
  targetSelect.value = hasVal ? currentVal : "auto";
}

function renderBoundGroup(state) {
  if (!boundSid || !groupPill) {
    groupPill?.classList.add("hidden");
    document.title = "CDPDeck 实况小窗";
    return;
  }
  const g = state.boundGroup || { title: boundSid, color: "blue" };
  const label = g.title || boundSid;
  groupTitleEl.textContent = label;
  groupPill.title = `绑定标签组：${label} (${boundSid})`;
  groupDot.className = `group-dot color-${g.color || "blue"}`;
  groupPill.classList.remove("hidden");
  document.title = `${label} · CDPDeck 实况`;
}

function renderActivity(act) {
  if (!act) {
    activityLabel.textContent = "";
    activityLabel.classList.remove("err");
    return;
  }
  activityLabel.textContent = act.summary || "";
  activityLabel.classList.toggle("err", act.ok === false);
}

function renderState(state) {
  currentState = state;
  const activeId = state.activeTabId;
  activeTabInfo = (state.tabs || []).find((t) => t.tabId === activeId) || null;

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
    if (activeTabInfo?.recording) {
      statusBadge.classList.add("rec");
      statusText.textContent = "REC";
    } else if (activeTabInfo && state.connected) {
      statusBadge.classList.add("live");
      statusText.textContent = "LIVE";
    } else if (!state.connected) {
      statusText.textContent = "OFFLINE";
    } else {
      statusText.textContent = "IDLE";
    }
  }

  renderBoundGroup(state);
  renderTargetSelect(state);
  btnFocus.disabled = !activeTabInfo;

  if (activeTabInfo) {
    urlLabel.textContent = activeTabInfo.url || activeTabInfo.title || `Tab #${activeTabInfo.tabId}`;
    urlLabel.title = activeTabInfo.url || "";
  } else {
    urlLabel.textContent = "尚未锁定页面";
    urlLabel.title = "";
  }

  if (state.paused) {
    hasFrameForCurrentTab = false;
    currentRenderedTabId = null;
    overlayTitle.textContent = "AI 控制已暂停";
    overlaySub.textContent = "点击右上角「恢复」继续后台操作与实况画面";
    overlay.classList.remove("hidden");
    drawPlaceholderCard("AI 控制已暂停", "点击右上角「恢复」继续");
  } else if (!activeTabInfo) {
    hasFrameForCurrentTab = false;
    currentRenderedTabId = null;
    overlayTitle.textContent = state.connected ? "等待 AI 操作标签页…" : "等待本地 Daemon 连接…";
    overlaySub.textContent = "后台静默直播，不影响你当前正在使用的前台窗口";
    overlay.classList.remove("hidden");
    drawPlaceholderCard(overlayTitle.textContent, "保持打开即可自动跟随 AI");
  } else if (currentRenderedTabId !== activeTabInfo.tabId) {
    hasFrameForCurrentTab = false;
    overlayTitle.textContent = `正在连接「${(activeTabInfo.title || `Tab #${activeTabInfo.tabId}`).slice(0, 24)}」`;
    overlaySub.textContent = "画面首帧到达后自动显示，可点「置顶」开启画中画";
    overlay.classList.remove("hidden");
  } else if (hasFrameForCurrentTab) {
    overlay.classList.add("hidden");
  }

  renderActivity(state.lastActivity);
}

function sendConfig() {
  if (!port) return;
  try {
    port.postMessage({ type: "MONITOR_CONFIGURE", ...desiredConfig });
  } catch {
    // ignore
  }
}

function connectPort() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    port = chrome.runtime.connect({ name: "cdpdeck-monitor" });
  } catch {
    reconnectTimer = setTimeout(connectPort, 1000);
    return;
  }

  sendConfig();

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "state") {
      renderState(msg);
    } else if (msg.type === "activity" && msg.activity) {
      if (currentState) currentState.lastActivity = msg.activity;
      renderActivity(msg.activity);
    } else if (msg.type === "frame" && msg.data) {
      enqueueFrame(msg);
    }
  });

  port.onDisconnect.addListener(() => {
    port = null;
    statusBadge.classList.remove("live", "rec");
    statusText.textContent = "RECONNECT";
    reconnectTimer = setTimeout(connectPort, 1000);
  });
}

targetSelect.addEventListener("change", () => {
  const val = targetSelect.value;
  if (val.startsWith("tab:")) {
    desiredConfig = {
      key: boundSid ? `sid:${boundSid}` : "auto",
      boundSid,
      mode: "pin_tab",
      pinnedTabId: Number(val.slice(4)),
      pinnedSid: boundSid
    };
  } else if (val.startsWith("sid:")) {
    desiredConfig = {
      key: boundSid ? `sid:${boundSid}` : "auto",
      boundSid,
      mode: "pin_session",
      pinnedSid: val.slice(4),
      pinnedTabId: null
    };
  } else {
    desiredConfig = {
      key: boundSid ? `sid:${boundSid}` : "auto",
      boundSid,
      mode: boundSid ? "pin_session" : "auto",
      pinnedSid: boundSid,
      pinnedTabId: null
    };
  }
  currentRenderedTabId = null;
  hasFrameForCurrentTab = false;
  sendConfig();
});

btnFocus.addEventListener("click", async () => {
  if (!activeTabInfo) return;
  try {
    await chrome.runtime.sendMessage({
      type: "POPUP_FOCUS_GROUP",
      firstTabId: activeTabInfo.tabId,
      windowId: activeTabInfo.windowId
    });
  } catch {
    // ignore
  }
});

btnPause.addEventListener("click", async () => {
  const currentlyPaused = Boolean(currentState?.paused);
  btnPause.disabled = true;
  try {
    await chrome.runtime.sendMessage({
      type: "POPUP_SET_SETTINGS",
      patch: { enabled: currentlyPaused }
    });
    if (port) port.postMessage({ type: "MONITOR_REFRESH" });
  } catch {
    // ignore
  } finally {
    btnPause.disabled = false;
  }
});

btnPip.addEventListener("click", async () => {
  if (document.pictureInPictureElement) {
    try {
      await document.exitPictureInPicture();
    } catch {
      // ignore
    }
    return;
  }
  if (!document.pictureInPictureEnabled || typeof canvas.captureStream !== "function") {
    btnPip.title = "当前环境不支持画中画置顶";
    activityLabel.textContent = "当前环境不支持画中画";
    activityLabel.classList.add("err");
    return;
  }
  try {
    if (!hasFrameForCurrentTab) {
      drawPlaceholderCard(overlayTitle.textContent || "CDPDeck 实况小窗", "等待画面推送…");
    }
    if (!pipStream) {
      pipStream = canvas.captureStream(15);
      pipVideo.srcObject = pipStream;
    }
    await pipVideo.play();
    await pipVideo.requestPictureInPicture();
  } catch (err) {
    activityLabel.textContent = `置顶失败: ${String(err?.message || err).slice(0, 40)}`;
    activityLabel.classList.add("err");
  }
});

pipVideo.addEventListener("enterpictureinpicture", () => {
  btnPip.textContent = "退出置顶";
});
pipVideo.addEventListener("leavepictureinpicture", () => {
  btnPip.textContent = "置顶";
});

drawPlaceholderCard("CDPDeck 实况小窗", "正在连接后台扩展…");
connectPort();
