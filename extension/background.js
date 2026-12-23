// CDPDeck v2 — MV3 Service Worker
// Connects to local MCP server over ws://127.0.0.1:<port>/extension (protocol v2)
// Provides per-conversation ownership-enforced Chrome Tab Groups + background CDP automation

import { BRIDGE_CONFIG } from "./bridge-config.js";
import { BridgeError, ERROR_CODES, toErrorPayload } from "./lib/errors.js";
import { assertAllowedUrl, assertTabAllowed, redactUrl } from "./lib/policy.js";
import {
  createOwnershipStore,
  formatGroupTitle,
  validateSessionId
} from "./lib/ownership.js";
import { createLockManager } from "./lib/locks.js";
import { computeBackoffMs } from "./lib/backoff.js";
import {
  computeMonitorWindowBounds,
  formatActivitySummary,
  monitorKeyFor,
  parseMonitorHash,
  resolveMonitorTargetTab,
  shouldStopScreencast
} from "./lib/monitor.js";

const BRIDGE_PROTOCOL_VERSION = 2;
const DEFAULT_PORT = Number(BRIDGE_CONFIG?.port) || 19222;
const DEFAULT_SETTINGS = {
  enabled: true,
  evaluateEnabled: false,
  fileUploadEnabled: false,
  autoOpenMonitor: false,
  port: DEFAULT_PORT
};

const GROUP_COLORS = [
  "blue",
  "purple",
  "cyan",
  "green",
  "pink",
  "orange",
  "yellow",
  "red"
];

const HEARTBEAT_MS = 15000;
const DEAD_MS = 35000;
const MAX_LOGS = 100;
const REF_GEN_SESSION_KEY = "cdpdeckRefGen";

let ws = null;
let wsConnecting = false;
let wsConnected = false;
let wsLastSeen = 0;
let wsAttempt = 0;
let reconnectTimer = null;
let pingTimer = null;

const attachedTabs = new Set(); // tabIds currently attached via chrome.debugger
const attachPromises = new Map(); // tabId -> Promise<void>
const tabNavGen = new Map(); // tabId -> monotonic generation incremented on loading/detach/release
const tabDetachGen = new Map(); // tabId -> global monotonic token set on attach & bumped on onDetach
const tabAttachTs = new Map(); // tabId -> epoch ms recorded just before Runtime.enable to filter pre-attach replays
let globalDetachSeq = 0;
const activeSessionRegistrations = new Map(); // sid -> in-flight open/attach count guarding clearSession
const primedTabs = new Map(); // tabId -> navGen at time of prime
const focusEmulatedTabs = new Set(); // tabIds with Emulation.setFocusEmulationEnabled(true) active
const tabRefGen = new Map(); // tabId -> integer snapshot generation (persisted in storage.session)
let refGensLoaded = false;
const removedBeforeRefGenLoad = new Set();
const tabLogs = new Map(); // tabId -> { console: [], network: [], reqMap: Map, networkWarning?: string }
const pendingRawAttaches = new Map(); // tabId -> Promise of in-flight chrome.debugger.attach (+ late cleanup)
const pendingDetaches = new Map(); // tabId -> Set<Promise> of in-flight chrome.debugger.detach calls
const windowActivateGen = new Map(); // windowId -> monotonic generation for screenshot activate-fallback
const windowPendingOps = new Map(); // windowId -> Promise for unsettled tabs.update / late restore
let pausedFlag = false;
let lastCommittedPaused = false;
let pauseSettingGen = 0;
let pauseRetryTimer = null;
const activeRecordings = new Map(); // tabId -> { recordingId, sid, tabId, startedAt, frameCount, title }
const screencastTabs = new Set(); // tabIds with an active Page.startScreencast session
const monitorPorts = new Map(); // port -> { key, boundSid, mode, pinnedSid, pinnedTabId, subscribedTabId }
const monitorSubscribersByTab = new Map(); // tabId -> Set<Port>
const monitorWindowsByKey = new Map(); // key ("auto" | "sid:<sid>") -> windowId
const monitorOpenInFlightByKey = new Map(); // key -> Promise
const lastActivityBySid = new Map(); // sid -> activity
const panelSubscribersByTab = new Map(); // tabId -> expiresAtMs
const latestScreencastFrameByTab = new Map(); // tabId -> { seq, data, width, height, ts }
const panelFrameWaitersByTab = new Map(); // tabId -> Set<() => void>
let screencastFrameSeq = 0;
let panelSweepTimer = null;
let lastActivity = null;
let lastActiveTabId = null;

const MONITOR_ACTIVITY_METHODS = new Set([
  "open_tab",
  "attach_tab",
  "navigate",
  "click",
  "hover",
  "type",
  "press_key",
  "select_option",
  "scroll",
  "upload_file",
  "snapshot",
  "screenshot",
  "wait_for",
  "evaluate",
  "record_start",
  "record_stop",
  "close_tab",
  "close_session"
]);
const MONITOR_AUTO_OPEN_METHODS = new Set([
  "open_tab",
  "attach_tab",
  "navigate",
  "click",
  "type",
  "scroll",
  "screenshot",
  "record_start"
]);

function detachPortFromTab(port, tabId) {
  if (tabId == null) return;
  const subs = monitorSubscribersByTab.get(tabId);
  if (!subs) return;
  subs.delete(port);
  if (subs.size === 0) {
    monitorSubscribersByTab.delete(tabId);
  }
}

function unsubscribeMonitorsForTab(tabId) {
  const subs = monitorSubscribersByTab.get(tabId);
  if (!subs) return;
  for (const port of Array.from(subs)) {
    const info = monitorPorts.get(port);
    if (info && info.subscribedTabId === tabId) {
      info.subscribedTabId = null;
    }
  }
  monitorSubscribersByTab.delete(tabId);
}

function hasActivePanelSubscriber(tabId, now = Date.now()) {
  const exp = panelSubscribersByTab.get(tabId);
  return Number.isFinite(exp) && exp > now;
}

function wakePanelFrameWaiters(tabId) {
  const waiters = panelFrameWaitersByTab.get(tabId);
  if (!waiters) return;
  panelFrameWaitersByTab.delete(tabId);
  for (const fn of waiters) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
}

function waitForPanelFrame(tabId, timeoutMs) {
  if (timeoutMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const set = panelFrameWaitersByTab.get(tabId);
      if (set) {
        set.delete(finish);
        if (set.size === 0) panelFrameWaitersByTab.delete(tabId);
      }
      resolve();
    };
    let set = panelFrameWaitersByTab.get(tabId);
    if (!set) {
      set = new Set();
      panelFrameWaitersByTab.set(tabId, set);
    }
    set.add(finish);
    const timer = setTimeout(finish, timeoutMs);
  });
}

function ensurePanelSweepTimer() {
  if (panelSweepTimer) return;
  panelSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [tid, exp] of Array.from(panelSubscribersByTab.entries())) {
      if (!Number.isFinite(exp) || exp <= now) {
        panelSubscribersByTab.delete(tid);
        wakePanelFrameWaiters(tid);
        void releaseScreencastIfUnused(tid, { stopCdp: true });
      }
    }
    if (panelSubscribersByTab.size === 0 && panelSweepTimer) {
      clearInterval(panelSweepTimer);
      panelSweepTimer = null;
    }
  }, 3000);
}

function clearAllMonitorSubscriptions() {
  monitorSubscribersByTab.clear();
  panelSubscribersByTab.clear();
  latestScreencastFrameByTab.clear();
  for (const tid of Array.from(panelFrameWaitersByTab.keys())) {
    wakePanelFrameWaiters(tid);
  }
  if (panelSweepTimer) {
    clearInterval(panelSweepTimer);
    panelSweepTimer = null;
  }
  for (const info of monitorPorts.values()) {
    info.subscribedTabId = null;
  }
}

async function startMonitorScreencastForTab(tabId) {
  if (tabId == null || pausedFlag) return false;
  return locks.withLock(`rec:${tabId}`, async () => {
    if (pausedFlag || !ownership.getTab(tabId)) return false;
    if ((monitorSubscribersByTab.get(tabId)?.size || 0) === 0 && !hasActivePanelSubscriber(tabId)) return false;
    if (activeRecordings.has(tabId) || screencastTabs.has(tabId)) {
      return true;
    }
    let liveTab;
    try {
      liveTab = await chrome.tabs.get(tabId);
      assertTabAllowed(liveTab, { allowBlank: false });
    } catch {
      return false;
    }
    try {
      await ensureDebugger(tabId, null);
    } catch {
      return false;
    }
    if (pausedFlag || !attachedTabs.has(tabId)) return false;
    if ((monitorSubscribersByTab.get(tabId)?.size || 0) === 0 && !hasActivePanelSubscriber(tabId)) return false;
    if (activeRecordings.has(tabId) || screencastTabs.has(tabId)) return true;
    const startGen = tabNavGen.get(tabId) || 0;
    if (!focusEmulatedTabs.has(tabId)) {
      try {
        await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }, null);
        if (attachedTabs.has(tabId) && (tabNavGen.get(tabId) || 0) === startGen) {
          focusEmulatedTabs.add(tabId);
        }
      } catch {
        // Non-fatal
      }
    }
    try {
      await cdp(
        tabId,
        "Page.startScreencast",
        { format: "jpeg", quality: 65, maxWidth: 960, maxHeight: 600, everyNthFrame: 2 },
        null
      );
      screencastTabs.add(tabId);
    } catch {
      return false;
    }
    // Best-effort nudge so static background tabs emit frame #0 immediately.
    const nudgeNonce = Math.random().toString(36).slice(2, 10);
    void chrome.debugger
      .sendCommand({ tabId }, "Runtime.evaluate", {
        expression: `(() => { const d = document.createElement('div'); d.setAttribute('data-cdpdeck-mon-nudge', ${JSON.stringify(nudgeNonce)}); d.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;pointer-events:none;background:transparent;will-change:transform;transform:translateZ(0);z-index:-2147483647'; (document.body||document.documentElement)?.appendChild(d); setTimeout(() => d.remove(), 50); return true; })()`,
        returnByValue: true
      })
      .catch(() => {});
    return true;
  });
}

async function releaseScreencastIfUnused(tabId, { stopCdp = true } = {}) {
  if (tabId == null) return;
  return locks.withLock(`rec:${tabId}`, async () => {
    if (!shouldStopScreencast(tabId, { activeRecordings, monitorSubscribersByTab, panelSubscribersByTab })) return;
    if (!screencastTabs.has(tabId)) return;
    screencastTabs.delete(tabId);
    if (stopCdp && attachedTabs.has(tabId)) {
      const stopCmd = chrome.debugger.sendCommand({ tabId }, "Page.stopScreencast").catch(() => {});
      await Promise.race([stopCmd, new Promise((r) => setTimeout(r, 500))]);
    }
  });
}

async function buildMonitorSnapshot(portInfo) {
  const ownState = ownership.snapshotState();
  const ownedTabs = [];
  const groupSeen = new Map();
  for (const [idStr, entry] of Object.entries(ownState.tabs)) {
    const tid = Number(idStr);
    if (!Number.isFinite(tid)) continue;
    let title = entry.title || `Tab #${tid}`;
    let url = "";
    let windowId = entry.windowId ?? null;
    try {
      const live = await chrome.tabs.get(tid);
      title = live.title || title;
      url = live.url ? redactUrl(live.url) : "";
      windowId = live.windowId ?? windowId;
    } catch {
      continue;
    }
    const groupTitle = ownership.getTitle(entry.sid) || formatGroupTitle(entry.sid);
    ownedTabs.push({
      tabId: tid,
      sid: entry.sid,
      groupTitle,
      color: hashSessionColor(entry.sid),
      title,
      url,
      windowId,
      lastUsed: entry.lastUsed || 0,
      recording: activeRecordings.has(tid)
    });
    if (!groupSeen.has(entry.sid)) {
      groupSeen.set(entry.sid, {
        sessionId: entry.sid,
        title: groupTitle,
        color: hashSessionColor(entry.sid),
        tabCount: 0,
        firstTabId: tid,
        windowId
      });
    }
    groupSeen.get(entry.sid).tabCount += 1;
  }
  ownedTabs.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
  const boundSid = typeof portInfo.boundSid === "string" && portInfo.boundSid.trim() ? portInfo.boundSid.trim() : null;
  const visibleTabs = boundSid ? ownedTabs.filter((t) => t.sid === boundSid) : ownedTabs;
  const effectiveLastActiveTabId =
    boundSid && lastActiveTabId != null && !visibleTabs.some((t) => t.tabId === lastActiveTabId)
      ? null
      : lastActiveTabId;
  const activeTabId = resolveMonitorTargetTab({
    mode: portInfo.mode,
    pinnedTabId: portInfo.pinnedTabId,
    pinnedSid: boundSid || portInfo.pinnedSid,
    lastActiveTabId: effectiveLastActiveTabId,
    ownedTabs: visibleTabs
  });
  const boundGroup = boundSid
    ? groupSeen.get(boundSid) || {
        sessionId: boundSid,
        title: ownership.getTitle(boundSid) || formatGroupTitle(boundSid),
        color: hashSessionColor(boundSid),
        tabCount: 0,
        firstTabId: null,
        windowId: null
      }
    : null;
  return {
    type: "state",
    connected: wsConnected,
    paused: pausedFlag,
    activeTabId,
    tabs: visibleTabs,
    groups: boundSid ? (boundGroup ? [boundGroup] : []) : Array.from(groupSeen.values()),
    boundSid,
    boundGroup,
    key: portInfo.key || monitorKeyFor(boundSid),
    recordingTabIds: Array.from(activeRecordings.keys()).filter((id) => !boundSid || visibleTabs.some((t) => t.tabId === id)),
    lastActivity: boundSid ? lastActivityBySid.get(boundSid) || null : lastActivity,
    mode: portInfo.mode,
    pinnedSid: portInfo.pinnedSid,
    pinnedTabId: portInfo.pinnedTabId
  };
}

async function syncPortSubscription(port, { startStream = true } = {}) {
  const info = monitorPorts.get(port);
  if (!info) return;
  let state;
  try {
    state = await buildMonitorSnapshot(info);
  } catch {
    return;
  }
  if (!monitorPorts.has(port)) return;
  const oldTabId = info.subscribedTabId;
  const nextTabId = pausedFlag ? null : state.activeTabId;
  if (oldTabId !== nextTabId) {
    detachPortFromTab(port, oldTabId);
    info.subscribedTabId = nextTabId;
    if (nextTabId != null) {
      let subs = monitorSubscribersByTab.get(nextTabId);
      if (!subs) {
        subs = new Set();
        monitorSubscribersByTab.set(nextTabId, subs);
      }
      subs.add(port);
    }
    if (oldTabId != null) {
      void releaseScreencastIfUnused(oldTabId, { stopCdp: true });
    }
    if (nextTabId != null && startStream) {
      void startMonitorScreencastForTab(nextTabId);
    }
  } else if (nextTabId != null && startStream && !activeRecordings.has(nextTabId) && !screencastTabs.has(nextTabId)) {
    void startMonitorScreencastForTab(nextTabId);
  }
  try {
    port.postMessage(state);
  } catch {
    // port disconnected
  }
}

function syncAllMonitorPorts({ startStream = true } = {}) {
  for (const port of Array.from(monitorPorts.keys())) {
    void syncPortSubscription(port, { startStream });
  }
}

function broadcastMonitorActivity(activity) {
  if (activity?.sid) {
    lastActivityBySid.set(activity.sid, activity);
  }
  for (const [port, info] of Array.from(monitorPorts.entries())) {
    if (info.boundSid && info.boundSid !== activity?.sid) continue;
    try {
      port.postMessage({ type: "activity", activity });
    } catch {
      // ignore
    }
  }
}

function configureMonitorPortsForKey(key, { mode, pinnedSid = null, pinnedTabId = null }) {
  for (const info of monitorPorts.values()) {
    if ((info.key || monitorKeyFor(info.boundSid)) !== key) continue;
    info.mode = mode;
    info.pinnedSid = pinnedSid;
    info.pinnedTabId = pinnedTabId;
  }
  for (const [port, info] of Array.from(monitorPorts.entries())) {
    if ((info.key || monitorKeyFor(info.boundSid)) !== key) continue;
    void syncPortSubscription(port, { startStream: !pausedFlag });
  }
}

async function discoverMonitorWindows() {
  for (const [key, wid] of Array.from(monitorWindowsByKey.entries())) {
    try {
      await chrome.windows.get(wid);
    } catch {
      monitorWindowsByKey.delete(key);
    }
  }
  const monitorBase = chrome.runtime.getURL("monitor.html");
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: `${monitorBase}*` });
  } catch {
    tabs = [];
  }
  for (const t of tabs) {
    if (t.windowId == null) continue;
    let hash = "";
    try {
      hash = new URL(t.url || "").hash;
    } catch {
      hash = "";
    }
    const parsed = parseMonitorHash(hash);
    if (!monitorWindowsByKey.has(parsed.key)) {
      monitorWindowsByKey.set(parsed.key, t.windowId);
    }
  }
  return tabs;
}

async function openMonitorWindow({ focused = true, sid = null, tabId = null } = {}) {
  const numTabId = tabId != null && Number.isFinite(Number(tabId)) ? Number(tabId) : null;
  let boundSid = typeof sid === "string" && sid.trim() ? sid.trim() : null;
  if (!boundSid && numTabId != null) {
    boundSid = ownership.getTab(numTabId)?.sid || null;
  }
  const key = monitorKeyFor(boundSid);

  const prevInFlight = monitorOpenInFlightByKey.get(key);
  if (prevInFlight) {
    await prevInFlight.catch(() => {});
  }

  const run = async () => {
    await discoverMonitorWindows();
    const hashParts = [];
    if (boundSid) {
      hashParts.push(`sid=${encodeURIComponent(boundSid)}`);
    }
    if (numTabId != null) {
      hashParts.push(`tab=${encodeURIComponent(String(numTabId))}`);
    }
    const url = chrome.runtime.getURL("monitor.html") + (hashParts.length > 0 ? `#${hashParts.join("&")}` : "");

    const existingWinId = monitorWindowsByKey.get(key);
    if (existingWinId != null) {
      try {
        await chrome.windows.get(existingWinId);
        if (focused) {
          await chrome.windows.update(existingWinId, { focused: true }).catch(() => {});
        }
        if (numTabId != null) {
          configureMonitorPortsForKey(key, { mode: "pin_tab", pinnedTabId: numTabId, pinnedSid: boundSid });
        } else if (boundSid) {
          configureMonitorPortsForKey(key, { mode: "pin_session", pinnedSid: boundSid, pinnedTabId: null });
        }
        return { ok: true, windowId: existingWinId, key, sid: boundSid, reused: true };
      } catch {
        monitorWindowsByKey.delete(key);
      }
    }

    let refWin = null;
    try {
      refWin = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    } catch {
      refWin = null;
    }
    const slotIndex = monitorWindowsByKey.size;
    const bounds = computeMonitorWindowBounds(refWin, { slotIndex });
    let win;
    try {
      win = await chrome.windows.create({
        url,
        type: "popup",
        width: bounds.width,
        height: bounds.height,
        left: bounds.left,
        top: bounds.top,
        focused: Boolean(focused)
      });
    } catch {
      win = await chrome.windows.create({
        url,
        type: "popup",
        width: bounds.width,
        height: bounds.height,
        focused: Boolean(focused)
      });
    }
    const createdId = win?.id ?? null;
    if (createdId != null) {
      monitorWindowsByKey.set(key, createdId);
    }
    return { ok: true, windowId: createdId, key, sid: boundSid, reused: false };
  };

  const p = run();
  monitorOpenInFlightByKey.set(key, p);
  try {
    return await p;
  } finally {
    if (monitorOpenInFlightByKey.get(key) === p) {
      monitorOpenInFlightByKey.delete(key);
    }
  }
}

async function closeMonitorWindow({ sid = null } = {}) {
  const targetSid = typeof sid === "string" && sid.trim() ? sid.trim() : null;
  const targetKey = targetSid ? monitorKeyFor(targetSid) : null;
  const allTabs = await discoverMonitorWindows();
  const closedWinIds = new Set();

  for (const [key, wid] of Array.from(monitorWindowsByKey.entries())) {
    if (targetKey && key !== targetKey) continue;
    monitorWindowsByKey.delete(key);
    try {
      await chrome.windows.remove(wid);
      closedWinIds.add(wid);
    } catch {
      // window may already be closed
    }
  }

  for (const t of allTabs) {
    let hash = "";
    try {
      hash = new URL(t.url || "").hash;
    } catch {
      hash = "";
    }
    const parsed = parseMonitorHash(hash);
    if (targetKey && parsed.key !== targetKey) continue;
    if (t.windowId != null && !closedWinIds.has(t.windowId)) {
      try {
        await chrome.windows.remove(t.windowId);
        closedWinIds.add(t.windowId);
        monitorWindowsByKey.delete(parsed.key);
        continue;
      } catch {
        // fallback to closing tab directly
      }
    }
    if (t.id != null) {
      await chrome.tabs.remove(t.id).catch(() => {});
      closedWinIds.add(`tab:${t.id}`);
    }
  }

  return { ok: true, closed: closedWinIds.size > 0, closedCount: closedWinIds.size, sid: targetSid };
}

async function maybeAutoCloseSessionMonitor(sid) {
  const cleanSid = typeof sid === "string" && sid.trim() ? sid.trim() : null;
  if (!cleanSid) return;
  if (ownership.getSessionTabs(cleanSid).length > 0) return;
  lastActivityBySid.delete(cleanSid);
  await closeMonitorWindow({ sid: cleanSid });
}

async function getMonitorStatus({ sid = null } = {}) {
  const targetSid = typeof sid === "string" && sid.trim() ? sid.trim() : null;
  const targetKey = targetSid ? monitorKeyFor(targetSid) : null;
  await discoverMonitorWindows();

  const portCountsByKey = new Map();
  for (const info of monitorPorts.values()) {
    const k = info.key || monitorKeyFor(info.boundSid);
    portCountsByKey.set(k, (portCountsByKey.get(k) || 0) + 1);
  }

  const windows = [];
  for (const [key, windowId] of monitorWindowsByKey.entries()) {
    if (targetKey && key !== targetKey) continue;
    windows.push({
      key,
      sid: key.startsWith("sid:") ? key.slice(4) : null,
      windowId,
      connectedClients: portCountsByKey.get(key) || 0
    });
  }

  const connectedClients = targetKey
    ? portCountsByKey.get(targetKey) || 0
    : monitorPorts.size;

  const snap = await buildMonitorSnapshot({
    key: targetKey || "auto",
    boundSid: targetSid,
    mode: targetSid ? "pin_session" : "auto",
    pinnedSid: targetSid,
    pinnedTabId: null
  });
  let autoOpenMonitor = false;
  try {
    const s = await getSettings();
    autoOpenMonitor = Boolean(s?.autoOpenMonitor);
  } catch {
    // ignore
  }
  return {
    ok: true,
    open: Boolean(windows.length > 0 || connectedClients > 0),
    windowId: windows[0]?.windowId ?? null,
    windows,
    connectedClients,
    activeTabId: snap.activeTabId ?? null,
    autoOpenMonitor,
    sid: targetSid
  };
}

async function applyEnabledSetting(enabled) {
  return locks.withLock("popup:settings", async () => {
    const isDisable = enabled === false;
    pauseSettingGen += 1;
    const myPauseGen = pauseSettingGen;
    pausedFlag = isDisable;
    if (!isDisable && pauseRetryTimer) {
      clearTimeout(pauseRetryTimer);
      pauseRetryTimer = null;
    }
    try {
      await chrome.storage.local.set({ enabled: !isDisable });
      lastCommittedPaused = pausedFlag;
    } catch (err) {
      pausedFlag = lastCommittedPaused;
      if (pausedFlag && getTrackedDebuggerTabs().length > 0) {
        schedulePauseRetry(pauseSettingGen);
      }
      throw new BridgeError(ERROR_CODES.INTERNAL, `保存设置失败: ${err?.message || err}`);
    }
    let pauseResult = null;
    if (isDisable) {
      pauseResult = await pauseAndDetachAll(myPauseGen);
    }
    updateActionBadge();
    syncAllMonitorPorts({ startStream: !pausedFlag });
    return { ok: true, paused: pausedFlag, remainingAttached: pauseResult?.remainingAttached || [] };
  });
}

async function handlePanelState(params = {}) {
  const rawSid = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : null;
  const rawTabId = params.tabId != null && Number.isFinite(Number(params.tabId)) ? Number(params.tabId) : null;
  const mode =
    params.mode === "pin_tab" && rawTabId != null
      ? "pin_tab"
      : params.mode === "pin_session" && rawSid
        ? "pin_session"
        : rawTabId != null
          ? "pin_tab"
          : rawSid
            ? "pin_session"
            : "auto";
  const includeFrame = Boolean(params.includeFrame);
  const afterFrameSeq = Number.isFinite(Number(params.afterFrameSeq)) ? Number(params.afterFrameSeq) : 0;
  const waitMs = Math.max(0, Math.min(2000, Math.floor(Number(params.waitMs) || 0)));
  const keepAliveMs = Math.max(2000, Math.min(15000, Math.floor(Number(params.keepAliveMs) || 6000)));

  const snap = await buildMonitorSnapshot({
    key: monitorKeyFor(rawSid),
    boundSid: null,
    mode,
    pinnedSid: rawSid,
    pinnedTabId: rawTabId
  });

  let frame = null;
  const activeTabId = snap.activeTabId ?? null;
  if (includeFrame && !pausedFlag && activeTabId != null) {
    panelSubscribersByTab.set(activeTabId, Date.now() + keepAliveMs);
    ensurePanelSweepTimer();
    const started = await startMonitorScreencastForTab(activeTabId);
    if (started) {
      let cur = latestScreencastFrameByTab.get(activeTabId) || null;
      if ((!cur || cur.seq <= afterFrameSeq) && waitMs > 0) {
        await waitForPanelFrame(activeTabId, waitMs);
        cur = latestScreencastFrameByTab.get(activeTabId) || null;
      }
      if (!cur && !pausedFlag && attachedTabs.has(activeTabId)) {
        try {
          const [shot, dims] = await Promise.all([
            chrome.debugger.sendCommand({ tabId: activeTabId }, "Page.captureScreenshot", {
              format: "jpeg",
              quality: 65
            }),
            chrome.debugger
              .sendCommand({ tabId: activeTabId }, "Runtime.evaluate", {
                expression: "({ w: window.innerWidth || 0, h: window.innerHeight || 0 })",
                returnByValue: true
              })
              .catch(() => null)
          ]);
          if (shot?.data) {
            screencastFrameSeq += 1;
            const w = Number(dims?.result?.value?.w) || 960;
            const h = Number(dims?.result?.value?.h) || 600;
            cur = {
              seq: screencastFrameSeq,
              data: shot.data,
              width: w,
              height: h,
              ts: Date.now()
            };
            latestScreencastFrameByTab.set(activeTabId, cur);
          }
        } catch {
          // non-fatal; next poll will receive screencast frame
        }
      }
      if (cur && cur.seq > afterFrameSeq) {
        frame = cur;
      }
    }
  }

  return {
    ok: true,
    ...snap,
    frameSeq: latestScreencastFrameByTab.get(activeTabId)?.seq || 0,
    frame
  };
}

async function handlePanelControl(params = {}) {
  const action = String(params.action || "").trim();
  if (action === "pause") {
    return applyEnabledSetting(false);
  }
  if (action === "resume") {
    return applyEnabledSetting(true);
  }
  if (action === "focus_tab") {
    const tabId = Number(params.tabId);
    if (!Number.isInteger(tabId) || tabId < 1) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "focus_tab requires a valid tabId.");
    }
    const tab = await chrome.tabs.get(tabId);
    await chrome.tabs.update(tabId, { active: true });
    if (tab.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    return { ok: true, tabId, windowId: tab.windowId ?? null };
  }
  if (action === "open_popup") {
    const sid = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : null;
    const tabId = params.tabId != null && Number.isFinite(Number(params.tabId)) ? Number(params.tabId) : null;
    return openMonitorWindow({ focused: true, sid, tabId });
  }
  throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Unknown panel control action: ${action}`);
}

const PANEL_KEY_MAP = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " }
};

async function handlePanelInput(params = {}) {
  const tabId = Number(params.tabId);
  if (!Number.isInteger(tabId) || tabId < 1) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "panel_input requires a valid tabId.");
  }
  if (!ownership.getTab(tabId)) {
    throw new BridgeError(ERROR_CODES.TAB_NOT_OWNED, `Tab #${tabId} is not owned by any CDPDeck session.`);
  }
  const kind = String(params.kind || "").trim();
  if (!["click", "wheel", "text", "key"].includes(kind)) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Invalid panel_input kind: ${kind}`);
  }

  let attachedTemporarily = false;
  if (!pausedFlag) {
    await ensureDebugger(tabId, null);
  } else {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
      attachedTemporarily = true;
    } catch (err) {
      const msg = String(err?.message || err);
      if (!msg.includes("Already attached")) {
        throw new BridgeError(ERROR_CODES.INTERNAL, `Takeover attach failed: ${msg}`);
      }
    }
  }

  const send = (method, cmdParams) => chrome.debugger.sendCommand({ tabId }, method, cmdParams);
  try {
    if (kind === "click") {
      const x = Math.max(0, Math.round(Number(params.x) || 0));
      const y = Math.max(0, Math.round(Number(params.y) || 0));
      const button = params.button === "right" || params.button === "middle" ? params.button : "left";
      const clickCount = Math.max(1, Math.min(3, Math.floor(Number(params.clickCount) || 1)));
      const modifiers = Number.isFinite(Number(params.modifiers)) ? Number(params.modifiers) : 0;
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount, modifiers });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount, modifiers });
    } else if (kind === "wheel") {
      const x = Math.max(0, Math.round(Number(params.x) || 0));
      const y = Math.max(0, Math.round(Number(params.y) || 0));
      const deltaX = Math.max(-2000, Math.min(2000, Math.round(Number(params.deltaX) || 0)));
      const deltaY = Math.max(-2000, Math.min(2000, Math.round(Number(params.deltaY) || 0)));
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
    } else if (kind === "text") {
      const text = typeof params.text === "string" ? params.text : "";
      if (!text || text.length > 4000) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "text must be 1..4000 characters.");
      }
      await send("Input.insertText", { text });
    } else if (kind === "key") {
      const rawKey = String(params.key || "");
      const mapped = PANEL_KEY_MAP[rawKey];
      const modifiers = Number.isFinite(Number(params.modifiers)) ? Number(params.modifiers) : 0;
      if (mapped) {
        await send("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: mapped.key,
          code: mapped.code,
          windowsVirtualKeyCode: mapped.keyCode,
          nativeVirtualKeyCode: mapped.keyCode,
          modifiers
        });
        if (mapped.text) {
          await send("Input.dispatchKeyEvent", {
            type: "char",
            key: mapped.key,
            code: mapped.code,
            text: mapped.text,
            unmodifiedText: mapped.text,
            windowsVirtualKeyCode: mapped.keyCode,
            modifiers
          });
        }
        await send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: mapped.key,
          code: mapped.code,
          windowsVirtualKeyCode: mapped.keyCode,
          nativeVirtualKeyCode: mapped.keyCode,
          modifiers
        });
      } else if (rawKey.length === 1) {
        const ch = rawKey;
        const vk = ch.toUpperCase().charCodeAt(0);
        await send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: ch,
          text: ch,
          unmodifiedText: ch,
          windowsVirtualKeyCode: vk,
          modifiers
        });
        await send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: ch,
          windowsVirtualKeyCode: vk,
          modifiers
        });
      } else {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Unsupported key: ${rawKey}`);
      }
    }
    return { ok: true, tabId, kind };
  } finally {
    if (attachedTemporarily) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }
}

function updateActionBadge() {
  if (!wsConnected) {
    chrome.action.setBadgeText({ text: "" });
    return;
  }
  if (!pausedFlag && activeRecordings.size > 0) {
    chrome.action.setBadgeText({ text: "REC" });
    chrome.action.setBadgeBackgroundColor({ color: "#ef4444" });
    return;
  }
  chrome.action.setBadgeText({ text: "ON" });
  chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
}

async function stopTabRecording(
  tabId,
  { reason = "stopped", notifyLeader = true, stopCdp = true, expectedRecordingId = null } = {}
) {
  return locks.withLock(`rec:${tabId}`, async () => {
    const rec = activeRecordings.get(tabId);
    if (!rec) return null;
    if (expectedRecordingId && rec.recordingId !== expectedRecordingId) return null;
    activeRecordings.delete(tabId);
    updateActionBadge();
    if (reason === "paused" || reason === "tab_closed" || reason === "url_blocked" || reason === "debugger_detached") {
      unsubscribeMonitorsForTab(tabId);
    }
    const shouldStop = shouldStopScreencast(tabId, { activeRecordings, monitorSubscribersByTab, panelSubscribersByTab });
    if (shouldStop) {
      screencastTabs.delete(tabId);
      if (stopCdp && attachedTabs.has(tabId)) {
        const stopCmd = chrome.debugger.sendCommand({ tabId }, "Page.stopScreencast").catch(() => {});
        await Promise.race([stopCmd, new Promise((r) => setTimeout(r, 500))]);
      }
    }
    void syncAllMonitorPorts({ startStream: !pausedFlag });
    if (notifyLeader && ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(
          JSON.stringify({
            type: "recording_ended",
            recordingId: rec.recordingId,
            tabId,
            reason
          })
        );
      } catch {
        // ignore
      }
    }
    return rec;
  });
}

async function stopAllRecordings({ reason = "stopped", notifyLeader = true, stopCdp = true } = {}) {
  const ids = Array.from(activeRecordings.keys());
  await Promise.allSettled(ids.map((id) => stopTabRecording(id, { reason, notifyLeader, stopCdp })));
}

function getTrackedDebuggerTabs() {
  return Array.from(
    new Set([...attachedTabs, ...attachPromises.keys(), ...pendingRawAttaches.keys(), ...pendingDetaches.keys()])
  );
}

function trackDetachPromise(tabId, detPromise) {
  let set = pendingDetaches.get(tabId);
  if (!set) {
    set = new Set();
    pendingDetaches.set(tabId, set);
  }
  set.add(detPromise);
  detPromise.finally(() => {
    const cur = pendingDetaches.get(tabId);
    if (cur) {
      cur.delete(detPromise);
      if (cur.size === 0) {
        pendingDetaches.delete(tabId);
      }
    }
  });
  return detPromise;
}

function detachTracked(tabId, timeoutMs = 300) {
  const det = trackDetachPromise(
    tabId,
    chrome.debugger
      .detach({ tabId })
      .then(
        () => {
          attachedTabs.delete(tabId);
          tabLogs.delete(tabId);
          void notifyIndicator(tabId, false);
          return { detached: true, error: null };
        },
        (err) => {
          const msg = String(err?.message || err);
          if (msg.includes("not attached") || msg.includes("No target") || msg.includes("No tab")) {
            attachedTabs.delete(tabId);
            tabLogs.delete(tabId);
            void notifyIndicator(tabId, false);
            return { detached: true, error: null };
          }
          return { detached: false, error: msg };
        }
      )
  );
  return Promise.race([
    det,
    new Promise((r) => setTimeout(() => r({ detached: false, timedOut: true, error: "Debugger detach timed out." }), timeoutMs))
  ]).finally(() => {
    if (pausedFlag && attachedTabs.has(tabId)) {
      schedulePauseRetry();
    }
  });
}

function schedulePauseRetry(myPauseGen = pauseSettingGen) {
  if (!pausedFlag || pauseSettingGen !== myPauseGen) return;
  if (getTrackedDebuggerTabs().length === 0) return;
  if (pauseRetryTimer) {
    clearTimeout(pauseRetryTimer);
    pauseRetryTimer = null;
  }
  pauseRetryTimer = setTimeout(() => {
    pauseRetryTimer = null;
    if (pausedFlag && pauseSettingGen === myPauseGen && getTrackedDebuggerTabs().length > 0) {
      void pauseAndDetachAll(myPauseGen);
    }
  }, 1500);
}

const pendingCleanupRetries = new Map(); // tabId -> { timerId, spec, releaseGen, sessionCloseGen }
const tabReleaseGen = new Map(); // tabId -> monotonic generation incremented on explicit release/close/remove
const sessionCloseGen = new Map(); // sid -> monotonic generation incremented on close_session

function getPendingCleanupTabsForSession(sid) {
  const out = [];
  for (const [tabId, rec] of pendingCleanupRetries.entries()) {
    if (rec?.spec?.sid === sid) {
      out.push({ tabId, ...rec.spec });
    }
  }
  return out;
}

function cancelPendingCleanupRetry(tabId) {
  tabReleaseGen.set(tabId, (tabReleaseGen.get(tabId) || 0) + 1);
  const rec = pendingCleanupRetries.get(tabId);
  if (rec != null) {
    clearTimeout(rec.timerId);
    pendingCleanupRetries.delete(tabId);
  }
}

function schedulePersistPendingCleanup(
  tabId,
  fallbackSpec = null,
  attempt = 0,
  expectedReleaseGen = null,
  expectedSessionCloseGen = null
) {
  if (attempt >= 5) return;
  const myReleaseGen = expectedReleaseGen ?? (tabReleaseGen.get(tabId) || 0);
  if ((tabReleaseGen.get(tabId) || 0) !== myReleaseGen) return;
  const entry = ownership.getTab(tabId);
  if (entry && !entry.pendingPauseCleanup && !fallbackSpec) return;
  if (!entry && !fallbackSpec) return;
  const effectiveSpec =
    fallbackSpec || (entry ? { sid: entry.sid, origin: entry.origin, windowId: entry.windowId } : null);
  const targetSid = effectiveSpec?.sid || entry?.sid || null;
  const mySessionCloseGen =
    expectedSessionCloseGen ?? (targetSid ? sessionCloseGen.get(targetSid) || 0 : 0);
  if (targetSid && (sessionCloseGen.get(targetSid) || 0) !== mySessionCloseGen) return;
  const prevRec = pendingCleanupRetries.get(tabId);
  if (prevRec != null) {
    clearTimeout(prevRec.timerId);
    pendingCleanupRetries.delete(tabId);
  }
  const boundedRetryOp = (p, label) => {
    p.catch(() => {});
    return Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), 500))
    ]);
  };
  const stillValid = (sidToCheck) =>
    (tabReleaseGen.get(tabId) || 0) === myReleaseGen &&
    (!sidToCheck || (sessionCloseGen.get(sidToCheck) || 0) === mySessionCloseGen);
  const timerId = setTimeout(() => {
    if (pendingCleanupRetries.get(tabId)?.timerId === timerId) {
      pendingCleanupRetries.delete(tabId);
    }
    if (!stillValid(targetSid)) return;
    void locks.withLock(`tab:${tabId}`, async () => {
      if (!stillValid(targetSid)) return;
      const cur = ownership.getTab(tabId);
      if (cur) {
        if (!cur.pendingPauseCleanup && (!effectiveSpec || cur.sid !== effectiveSpec.sid)) return;
        const curSid = cur.sid;
        try {
          await boundedRetryOp(
            ownership.registerTab(tabId, {
              sid: curSid,
              origin: cur.origin || effectiveSpec?.origin || "attached",
              windowId: cur.windowId ?? effectiveSpec?.windowId,
              lastUsed: typeof cur.lastUsed === "number" ? cur.lastUsed : 0,
              pendingPauseCleanup: true,
              shouldCommit: () => stillValid(curSid)
            }),
            "retry_register_flag"
          );
          if (stillValid(curSid) && !ownership.getTab(tabId)?.pendingPauseCleanup) {
            schedulePersistPendingCleanup(tabId, effectiveSpec, attempt + 1, myReleaseGen, mySessionCloseGen);
          }
        } catch {
          schedulePersistPendingCleanup(tabId, effectiveSpec, attempt + 1, myReleaseGen, mySessionCloseGen);
        }
        return;
      }
      if (!effectiveSpec) return;
      try {
        let liveTab;
        try {
          liveTab = await boundedRetryOp(chrome.tabs.get(tabId), "retry_tabs_get");
        } catch (getErr) {
          if (String(getErr?.message || getErr).includes("No tab with id")) {
            return;
          }
          throw getErr;
        }
        if (!liveTab) return;
        if (!stillValid(effectiveSpec.sid) || ownership.getTab(tabId)) return;
        await boundedRetryOp(
          ownership.registerTab(tabId, {
            sid: effectiveSpec.sid,
            origin: effectiveSpec.origin,
            windowId: liveTab.windowId ?? effectiveSpec.windowId,
            lastUsed: 0,
            pendingPauseCleanup: true,
            shouldCommit: () => stillValid(effectiveSpec.sid) && !ownership.getTab(tabId)
          }),
          "retry_register"
        );
      } catch {
        schedulePersistPendingCleanup(tabId, effectiveSpec, attempt + 1, myReleaseGen, mySessionCloseGen);
      }
    });
  }, Math.min(500 * Math.pow(2, attempt), 5000));
  pendingCleanupRetries.set(tabId, {
    timerId,
    spec: effectiveSpec,
    releaseGen: myReleaseGen,
    sessionCloseGen: mySessionCloseGen
  });
}

async function persistPendingCleanupWithRetry(
  tabId,
  { sid, origin, windowId },
  expectedReleaseGen = null,
  expectedSessionCloseGen = null
) {
  const myReleaseGen = expectedReleaseGen ?? (tabReleaseGen.get(tabId) || 0);
  const mySessionCloseGen = expectedSessionCloseGen ?? (sessionCloseGen.get(sid) || 0);
  const stillValid = () =>
    (tabReleaseGen.get(tabId) || 0) === myReleaseGen && (sessionCloseGen.get(sid) || 0) === mySessionCloseGen;
  if (!stillValid()) return;
  const spec = { sid, origin, windowId };
  const existingEntry = ownership.getTab(tabId);
  const preservedLastUsed =
    existingEntry && existingEntry.sid === sid && typeof existingEntry.lastUsed === "number"
      ? existingEntry.lastUsed
      : 0;
  let persisted = false;
  try {
    await Promise.race([
      ownership
        .registerTab(tabId, {
          ...spec,
          lastUsed: preservedLastUsed,
          pendingPauseCleanup: true,
          shouldCommit: stillValid
        })
        .then((res) => {
          if (res) persisted = true;
        }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 1000))
    ]);
  } catch {
    if (stillValid() && ownership.getTab(tabId)?.sid === sid) {
      ownership.markPendingCleanup(tabId);
    }
  }
  if (!persisted && stillValid()) {
    schedulePersistPendingCleanup(tabId, spec, 0, myReleaseGen, mySessionCloseGen);
  }
}

function assertSessionNotClosed(sid, expectedCloseGen) {
  if (expectedCloseGen != null && (sessionCloseGen.get(sid) || 0) !== expectedCloseGen) {
    throw new BridgeError(ERROR_CODES.CANCELLED, `Session "${sid}" was closed during operation.`);
  }
}

function assertBoundNavGen(tabId, ctx) {
  if (ctx?.boundTabId === tabId && (tabNavGen.get(tabId) || 0) !== ctx.boundNavGen) {
    throw new BridgeError(ERROR_CODES.STALE_REF, "Tab navigated during operation; retry against updated page.");
  }
}

function assertNotPausedSync() {
  if (pausedFlag) {
    throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
  }
}

async function assertNotPaused(ctx = null) {
  assertNotPausedSync();
  const curSettings = await getSettings(ctx);
  if (!curSettings.enabled || pausedFlag) {
    throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
  }
}

const locks = createLockManager();
const ownership = createOwnershipStore({
  async get(key) {
    const res = await chrome.storage.local.get(key);
    return res[key];
  },
  async set(key, value) {
    await chrome.storage.local.set({ [key]: value });
  }
});

async function loadRefGens(myGen = null) {
  if (!chrome.storage.session) {
    refGensLoaded = true;
    return;
  }
  const res = await runCtxStorage(
    chrome.storage.session.get(REF_GEN_SESSION_KEY),
    null,
    "init_ref_gens",
    2000
  );
  if (myGen != null && initGen !== myGen) return;
  const stored = res?.[REF_GEN_SESSION_KEY];
  if (stored && typeof stored === "object") {
    for (const [k, v] of Object.entries(stored)) {
      const id = Number(k);
      if (removedBeforeRefGenLoad.has(id)) continue;
      if (Number.isInteger(v) && v > 0) {
        tabRefGen.set(id, Math.max(tabRefGen.get(id) || 0, v));
      }
    }
  }
  refGensLoaded = true;
  if (removedBeforeRefGenLoad.size > 0) {
    removedBeforeRefGenLoad.clear();
    void saveRefGens();
  }
}

async function saveRefGensStrict() {
  if (!chrome.storage.session) return;
  const obj = {};
  for (const [k, v] of tabRefGen.entries()) {
    obj[String(k)] = v;
  }
  await chrome.storage.session.set({ [REF_GEN_SESSION_KEY]: obj });
}

async function saveRefGens() {
  try {
    await saveRefGensStrict();
  } catch {
    // ignore best-effort cleanup save
  }
}

function bumpNavGen(tabId) {
  const next = (tabNavGen.get(tabId) || 0) + 1;
  tabNavGen.set(tabId, next);
  primedTabs.delete(tabId);
  focusEmulatedTabs.delete(tabId);
  return next;
}

function getTabLogStore(tabId) {
  let store = tabLogs.get(tabId);
  if (!store) {
    store = { console: [], network: [], reqMap: new Map(), networkWarning: null };
    tabLogs.set(tabId, store);
  }
  return store;
}

function pushBounded(arr, item) {
  arr.push(item);
  if (arr.length > MAX_LOGS) arr.splice(0, arr.length - MAX_LOGS);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId == null) return;
  if (method === "Page.frameNavigated" && !params?.frame?.parentId) {
    bumpNavGen(tabId);
    return;
  }
  if (method === "Page.screencastFrame") {
    const rec = activeRecordings.get(tabId);
    const subs = monitorSubscribersByTab.get(tabId);
    const frameData = params?.data || "";
    const frameWidth = params?.metadata?.deviceWidth ?? 0;
    const frameHeight = params?.metadata?.deviceHeight ?? 0;
    if (!pausedFlag && frameData) {
      const ts = Date.now();
      screencastFrameSeq += 1;
      latestScreencastFrameByTab.set(tabId, {
        seq: screencastFrameSeq,
        data: frameData,
        width: frameWidth,
        height: frameHeight,
        ts
      });
      wakePanelFrameWaiters(tabId);
      if (subs && subs.size > 0) {
        const msg = {
          type: "frame",
          tabId,
          width: frameWidth,
          height: frameHeight,
          ts,
          data: frameData
        };
        for (const port of Array.from(subs)) {
          try {
            port.postMessage(msg);
          } catch {
            detachPortFromTab(port, tabId);
          }
        }
      }
    }
    if (rec && !pausedFlag && ws && ws.readyState === WebSocket.OPEN) {
      rec.frameCount += 1;
      try {
        ws.send(
          JSON.stringify({
            type: "screencast_frame",
            recordingId: rec.recordingId,
            tabId,
            cdpSessionId: params?.sessionId ?? null,
            timestamp: params?.metadata?.timestamp ?? null,
            width: frameWidth,
            height: frameHeight,
            data: frameData
          })
        );
        return;
      } catch {
        // fall through to immediate ack & stop
      }
    }
    void chrome.debugger
      .sendCommand({ tabId }, "Page.screencastFrameAck", { sessionId: params?.sessionId })
      .catch(() => {});
    if (rec) {
      void stopTabRecording(tabId, {
        reason: pausedFlag ? "paused" : "disconnected",
        notifyLeader: false,
        stopCdp: true
      });
    } else if (pausedFlag || (!monitorSubscribersByTab.get(tabId)?.size && !hasActivePanelSubscriber(tabId))) {
      void releaseScreencastIfUnused(tabId, { stopCdp: true });
    }
    return;
  }
  if ((!attachedTabs.has(tabId) && !attachPromises.has(tabId)) || !ownership.getTab(tabId)) return;
  const store = getTabLogStore(tabId);

  if (method === "Runtime.consoleAPICalled") {
    const attachTs = tabAttachTs.get(tabId) || 0;
    const rawTs = typeof params.timestamp === "number" ? params.timestamp : null;
    // V8 Runtime.enable replays pre-attachment console messages with their original epoch ms timestamp; skip them.
    if (rawTs != null && rawTs > 1e12 && attachTs > 0 && rawTs < attachTs) {
      return;
    }
    const text = (params.args || [])
      .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ""))
      .join(" ")
      .slice(0, 500);
    pushBounded(store.console, {
      ts: rawTs != null && rawTs > 1e12 ? Math.round(rawTs) : Date.now(),
      level: params.type || "log",
      text
    });
  } else if (method === "Runtime.exceptionThrown") {
    const attachTs = tabAttachTs.get(tabId) || 0;
    const rawTs = typeof params.timestamp === "number" ? params.timestamp : null;
    // V8 Runtime.enable also replays pre-attachment uncaught exceptions with their original epoch ms timestamp; skip them.
    if (rawTs != null && rawTs > 1e12 && attachTs > 0 && rawTs < attachTs) {
      return;
    }
    const d = params.exceptionDetails || {};
    pushBounded(store.console, {
      ts: rawTs != null && rawTs > 1e12 ? Math.round(rawTs) : Date.now(),
      level: "exception",
      text: (d.exception?.description || d.text || "Uncaught exception").slice(0, 500)
    });
  } else if (method === "Network.requestWillBeSent") {
    const entry = {
      ts: Date.now(),
      requestId: params.requestId,
      method: params.request?.method || "GET",
      url: redactUrl(String(params.request?.url || "")).slice(0, 300),
      type: params.type || "",
      status: null,
      error: null
    };
    store.reqMap.set(params.requestId, entry);
    pushBounded(store.network, entry);
    if (store.reqMap.size > MAX_LOGS * 2) {
      const firstKey = store.reqMap.keys().next().value;
      if (firstKey !== undefined) store.reqMap.delete(firstKey);
    }
  } else if (method === "Network.responseReceived") {
    const entry = store.reqMap.get(params.requestId);
    if (entry) {
      entry.status = params.response?.status ?? null;
      entry.mimeType = params.response?.mimeType || undefined;
    }
  } else if (method === "Network.loadingFailed") {
    const entry = store.reqMap.get(params.requestId);
    if (entry) {
      entry.error = params.errorText || "failed";
    }
  }
});

async function getSettings(ctx = null) {
  assertContextActive(ctx);
  const req = chrome.storage.local.get(DEFAULT_SETTINGS);
  req.catch(() => {});
  let stored;
  if (ctx) {
    const budgetLeft = ctx.deadline ? Math.max(1, ctx.deadline - Date.now()) : 15000;
    try {
      stored = await raceWithBudgetAndCancel(req, ctx, budgetLeft, "__settings_timeout__");
    } catch (err) {
      if (err?.message === "__settings_timeout__") {
        throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out reading CDPDeck settings.");
      }
      throw err;
    }
  } else {
    stored = await req;
  }
  return {
    enabled: Boolean(stored.enabled),
    evaluateEnabled: Boolean(stored.evaluateEnabled),
    fileUploadEnabled: Boolean(stored.fileUploadEnabled),
    autoOpenMonitor: Boolean(stored.autoOpenMonitor),
    port: Number(stored.port) || DEFAULT_PORT
  };
}

async function runCtxStorage(promise, ctx, label, fallbackMs = 15000) {
  promise.catch(() => {});
  if (!ctx) {
    return Promise.race([
      promise,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`Timed out waiting for ${label}`)), fallbackMs))
    ]);
  }
  const budgetLeft = ctx.deadline ? Math.max(1, ctx.deadline - Date.now()) : fallbackMs;
  try {
    return await raceWithBudgetAndCancel(promise, ctx, budgetLeft, `__storage_timeout_${label}__`);
  } catch (err) {
    if (err?.message === `__storage_timeout_${label}__`) {
      throw new BridgeError(ERROR_CODES.TIMEOUT, `Timed out waiting for ${label}.`);
    }
    throw err;
  }
}

async function boundedRelease(tabId, ctx = null) {
  const rel = ownership.release(tabId).catch(() => {});
  if (!ctx) {
    await Promise.race([rel, new Promise((r) => setTimeout(r, 300))]);
    return;
  }
  const budgetLeft = ctx.deadline ? Math.min(300, Math.max(1, ctx.deadline - Date.now())) : 300;
  await raceWithBudgetAndCancel(rel, ctx, budgetLeft, "__bounded_release_timeout__").catch(() => {});
}

const sessionConfirmedTitleGen = new Map();
const groupTitleGen = new Map();
const indicatorSeq = new Map();

function hashSessionColor(sessionId) {
  let h = 0;
  const s = String(sessionId || "default");
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) >>> 0;
  }
  return GROUP_COLORS[h % GROUP_COLORS.length];
}

async function notifyIndicator(tabId, active, color = "blue") {
  const seq = (indicatorSeq.get(tabId) || 0) + 1;
  indicatorSeq.set(tabId, seq);
  const work = (async () => {
    try {
      if (active) {
        if (pausedFlag) return;
        const s = await getSettings();
        if (!s.enabled || pausedFlag || indicatorSeq.get(tabId) !== seq || !ownership.getTab(tabId)) return;
      }
      if (indicatorSeq.get(tabId) !== seq) return;
      if (active && pausedFlag) return;
      await chrome.tabs.sendMessage(tabId, {
        type: "AGY_INDICATOR",
        active,
        color: color || "blue"
      });
    } catch {
      // Ignore tabs where content script cannot run
    }
  })();
  await Promise.race([work, new Promise((r) => setTimeout(r, 250))]);
}

function buildNewGroupOptions(tab) {
  return tab?.windowId != null
    ? { tabIds: [tab.id], createProperties: { windowId: tab.windowId } }
    : { tabIds: [tab.id] };
}

async function ensureTabInSessionGroup(
  tab,
  sessionId,
  customTitle,
  ctx = null,
  tabOrigin = "attached",
  expectedSessionCloseGen = null
) {
  const sid = validateSessionId(sessionId);
  return locks.withLock(`group:${sid}:${tab.windowId}`, async () => {
    assertContextActive(ctx);
    await assertNotPaused(ctx);
    assertContextActive(ctx);
    assertBoundNavGen(tab.id, ctx);
    const releaseGenAtGroupStart = tabReleaseGen.get(tab.id) || 0;
    const sessionCloseGenAtGroupStart = expectedSessionCloseGen ?? (sessionCloseGen.get(sid) || 0);
    assertSessionNotClosed(sid, sessionCloseGenAtGroupStart);
    const prevStoredGroupId = ownership.getGroupId(sid, tab.windowId);
    const prevStoredTitle = ownership.getTitle(sid);
    const title = formatGroupTitle(sid, customTitle || prevStoredTitle);
    let visibleGroupTitle = title;
    let appliedGroupTitle = title;
    const color = hashSessionColor(sid);

    const winTitleKey = `${sid}:${tab.windowId}`;
    const confirmedGenAtStart = sessionConfirmedTitleGen.get(sid) || 0;
    let groupId = prevStoredGroupId;
    let prevTitle = null;
    let titleBeforeWrite = prevStoredTitle;
    let updatedExistingTitle = false;
    let titleUpdateResolved = false;
    let myWinTitleGen = null;
    let myConfirmedTitleGen = null;
    let groupedHere = false;
    let groupResolved = false;
    let savedGroupMapping = false;
    let savedGroupTitle = false;
    let groupAborted = false;
    const prevGroupId = typeof tab.groupId === "number" && tab.groupId >= 0 ? tab.groupId : null;
    let prevGroupMeta = null;
    if (prevGroupId != null && prevGroupId !== groupId) {
      try {
        const pg = chrome.tabGroups.get(prevGroupId);
        pg.catch(() => {});
        if (ctx) {
          const budgetLeft = ctx.deadline ? Math.max(1, ctx.deadline - Date.now()) : 15000;
          prevGroupMeta = await raceWithBudgetAndCancel(pg, ctx, budgetLeft, "__prev_group_get_timeout__");
        } else {
          prevGroupMeta = await pg;
        }
      } catch (err) {
        if (err?.message === "__prev_group_get_timeout__") {
          throw new BridgeError(ERROR_CODES.TIMEOUT, `Timed out checking tab group ${prevGroupId}.`);
        }
        if (err instanceof BridgeError) throw err;
        prevGroupMeta = null;
      }
    }

    const undoGroupChanges = async ({ tabRemoved = false } = {}) => {
      if (!groupedHere && !updatedExistingTitle && !savedGroupMapping) {
        return [];
      }
      const boundedUndo = (promise, label) => {
        promise.catch(() => {});
        return Promise.race([
          promise,
          new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), 300))
        ]);
      };
      const undoErrors = [];
      if (!pausedFlag && !tabRemoved && groupedHere) {
        if (prevGroupId != null && prevGroupId !== groupId) {
          try {
            if (!pausedFlag) {
              await boundedUndo(chrome.tabs.group({ groupId: prevGroupId, tabIds: [tab.id] }), "restore prev group");
            }
          } catch (err) {
            if (!pausedFlag && prevGroupMeta) {
              try {
                const recreatedId = await boundedUndo(
                  chrome.tabs.group(buildNewGroupOptions(tab)),
                  "recreate prev group"
                );
                if (!pausedFlag) {
                  await boundedUndo(
                    chrome.tabGroups.update(recreatedId, {
                      title: prevGroupMeta.title || "",
                      color: prevGroupMeta.color,
                      collapsed: Boolean(prevGroupMeta.collapsed)
                    }),
                    "update recreated group"
                  );
                }
              } catch (recErr) {
                undoErrors.push(`recreate prev group ${prevGroupId} failed: ${recErr?.message || recErr}`);
                if (!pausedFlag) {
                  try {
                    await boundedUndo(chrome.tabs.ungroup(tab.id), "fallback ungroup");
                  } catch (uErr) {
                    undoErrors.push(`fallback ungroup failed: ${uErr?.message || uErr}`);
                  }
                }
              }
            } else if (!pausedFlag) {
              undoErrors.push(`restore prev group ${prevGroupId} failed: ${err?.message || err}`);
              try {
                await boundedUndo(chrome.tabs.ungroup(tab.id), "fallback ungroup");
              } catch (uErr) {
                undoErrors.push(`fallback ungroup failed: ${uErr?.message || uErr}`);
              }
            }
          }
        } else if (!pausedFlag) {
          try {
            await boundedUndo(chrome.tabs.ungroup(tab.id), "ungroup");
          } catch (err) {
            undoErrors.push(`ungroup failed: ${err?.message || err}`);
          }
        }
      }

      if (!pausedFlag && updatedExistingTitle && groupId != null && prevTitle != null && myWinTitleGen != null && groupTitleGen.get(winTitleKey) === myWinTitleGen) {
        const curGroup = await Promise.race([
          chrome.tabGroups.get(groupId).catch(() => null),
          new Promise((r) => setTimeout(() => r(null), 300))
        ]);
        if (!pausedFlag && curGroup && curGroup.title === appliedGroupTitle) {
          try {
            await boundedUndo(chrome.tabGroups.update(groupId, { title: prevTitle }), "restore group title");
          } catch (err) {
            undoErrors.push(`restore group title failed: ${err?.message || err}`);
          }
        }
      }
      if (savedGroupMapping) {
        const otherTabsInGroup =
          prevStoredGroupId == null && groupId != null
            ? (
                await Promise.race([
                  chrome.tabs.query({ groupId }).catch(() => []),
                  new Promise((r) => setTimeout(() => r([]), 300))
                ])
              ).filter((t) => t.id !== tab.id)
            : [];
        // Re-check ownership synchronously after all awaits so concurrent creates/registrations are never clobbered.
        const currentStoredGroupId = ownership.getGroupId(sid, tab.windowId);
        const otherOwnedInWindow = ownership
          .getSessionTabs(sid)
          .filter((t) => t.tabId !== tab.id && t.windowId === tab.windowId);
        if (prevStoredGroupId == null) {
          if (
            (currentStoredGroupId === groupId || currentStoredGroupId == null) &&
            otherOwnedInWindow.length === 0 &&
            otherTabsInGroup.length === 0
          ) {
            try {
              const titleToRestore =
                myConfirmedTitleGen != null && sessionConfirmedTitleGen.get(sid) === myConfirmedTitleGen
                  ? titleBeforeWrite
                  : ownership.getTitle(sid);
              await boundedUndo(
                ownership.restoreGroupState(sid, tab.windowId, {
                  prevGroupId: null,
                  prevTitle: titleToRestore
                }),
                "restore ownership group state"
              );
            } catch (err) {
              undoErrors.push(`restore ownership group state failed: ${err?.message || err}`);
            }
          }
        } else if (
          (updatedExistingTitle || savedGroupTitle) &&
          myConfirmedTitleGen != null &&
          sessionConfirmedTitleGen.get(sid) === myConfirmedTitleGen &&
          currentStoredGroupId === groupId &&
          ownership.getTitle(sid) === title
        ) {
          try {
            await boundedUndo(
              ownership.restoreGroupState(sid, tab.windowId, {
                prevGroupId: currentStoredGroupId,
                prevTitle: titleBeforeWrite
              }),
              "restore ownership group title"
            );
          } catch (err) {
            undoErrors.push(`restore ownership group title failed: ${err?.message || err}`);
          }
        }
      }
      return undoErrors;
    };

    const runGroupStep = async (stepPromise, label) => {
      stepPromise.catch(() => {});
      if (!ctx) return stepPromise;
      const budgetLeft = ctx.deadline ? Math.max(1, ctx.deadline - Date.now()) : 15000;
      try {
        return await raceWithBudgetAndCancel(stepPromise, ctx, budgetLeft, `__group_step_timeout_${label}__`);
      } catch (err) {
        if (err?.message === `__group_step_timeout_${label}__`) {
          throw new BridgeError(ERROR_CODES.TIMEOUT, `Timed out during tab group ${label}.`);
        }
        throw err;
      }
    };

    try {
      if (groupId != null) {
        try {
          const g = await runGroupStep(chrome.tabGroups.get(groupId), "get");
          if (!g || g.windowId !== tab.windowId) {
            groupId = null;
          } else {
            visibleGroupTitle = typeof g.title === "string" ? g.title : "";
            if (customTitle && g.title !== title) {
              assertContextActive(ctx);
              assertNotPausedSync();
              assertBoundNavGen(tab.id, ctx);
              prevTitle = g.title;
              myWinTitleGen = (groupTitleGen.get(winTitleKey) || 0) + 1;
              groupTitleGen.set(winTitleKey, myWinTitleGen);
              const updCall = chrome.tabGroups.update(groupId, { title });
              updCall.then(
                () => {
                  titleUpdateResolved = true;
                  if (!pausedFlag && groupAborted && prevTitle != null && groupId != null) {
                    void locks.withLock(`group:${sid}:${tab.windowId}`, async () => {
                      if (pausedFlag || groupTitleGen.get(winTitleKey) !== myWinTitleGen) return;
                      const cur = await Promise.race([
                        chrome.tabGroups.get(groupId).catch(() => null),
                        new Promise((r) => setTimeout(() => r(null), 300))
                      ]);
                      if (!pausedFlag && cur && cur.title === title) {
                        await Promise.race([
                          chrome.tabGroups.update(groupId, { title: prevTitle }).catch(() => {}),
                          new Promise((r) => setTimeout(r, 300))
                        ]);
                      }
                    });
                  }
                },
                () => {}
              );
              await runGroupStep(updCall, "update_title");
              updatedExistingTitle = true;
              visibleGroupTitle = title;
              if ((sessionConfirmedTitleGen.get(sid) || 0) === confirmedGenAtStart) {
                myConfirmedTitleGen = confirmedGenAtStart + 1;
                sessionConfirmedTitleGen.set(sid, myConfirmedTitleGen);
              }
              assertContextActive(ctx);
            }
          }
        } catch (err) {
          if (err instanceof BridgeError) throw err;
          groupId = null;
        }
      }

      assertContextActive(ctx);
      const attachLateGroupCleanup = (groupCall) => {
        groupCall.then(
          (newGid) => {
            groupResolved = true;
            if (typeof newGid === "number" && groupId == null) {
              groupId = newGid;
            }
            if (!groupAborted) return;
            void locks.withLock(`tab:${tab.id}`, async () => {
              if (
                (tabReleaseGen.get(tab.id) || 0) !== releaseGenAtGroupStart ||
                (sessionCloseGen.get(sid) || 0) !== sessionCloseGenAtGroupStart
              ) {
                return;
              }
              const curEntry = ownership.getTab(tab.id);
              if (pausedFlag) {
                // Pause prevented ungrouping the late-grouped tab; preserve mapping only if none exists yet, and keep tab discoverable.
                const curGroupId = ownership.getGroupId(sid, tab.windowId);
                if (typeof newGid === "number" && curGroupId == null) {
                  await Promise.race([
                    ownership.setGroup(sid, tab.windowId, newGid, undefined).catch(() => {}),
                    new Promise((r) => setTimeout(r, 300))
                  ]);
                }
                const needsPendingFlag = curGroupId != null && typeof newGid === "number" && curGroupId !== newGid;
                if (!curEntry) {
                  await persistPendingCleanupWithRetry(
                    tab.id,
                    { sid, origin: tabOrigin, windowId: tab.windowId },
                    releaseGenAtGroupStart,
                    sessionCloseGenAtGroupStart
                  );
                } else if (curEntry.sid === sid) {
                  if (needsPendingFlag) {
                    ownership.markPendingCleanup(tab.id);
                    await persistPendingCleanupWithRetry(
                      tab.id,
                      {
                        sid,
                        origin: curEntry.origin,
                        windowId: tab.windowId
                      },
                      releaseGenAtGroupStart,
                      sessionCloseGenAtGroupStart
                    );
                  } else {
                    await Promise.race([
                      ownership.touchTab(tab.id, tab.windowId).catch(() => {}),
                      new Promise((r) => setTimeout(r, 300))
                    ]);
                  }
                }
                return;
              }
              if (curEntry) return;
              const boundedLate = (p) => {
                p.catch(() => {});
                return Promise.race([
                  p,
                  new Promise((_, rej) => setTimeout(() => rej(new Error("late cleanup timeout")), 300))
                ]);
              };
              if (prevGroupId != null && prevGroupId !== groupId) {
                try {
                  if (!pausedFlag) {
                    await boundedLate(chrome.tabs.group({ groupId: prevGroupId, tabIds: [tab.id] }));
                  }
                } catch {
                  if (pausedFlag || ownership.getTab(tab.id)) return;
                  if (prevGroupMeta) {
                    try {
                      const recreatedId = await boundedLate(chrome.tabs.group(buildNewGroupOptions(tab)));
                      if (!pausedFlag) {
                        await boundedLate(
                          chrome.tabGroups.update(recreatedId, {
                            title: prevGroupMeta.title || "",
                            color: prevGroupMeta.color,
                            collapsed: Boolean(prevGroupMeta.collapsed)
                          })
                        );
                      }
                    } catch {
                      if (!pausedFlag && !ownership.getTab(tab.id)) {
                        await boundedLate(chrome.tabs.ungroup(tab.id)).catch(() => {});
                      }
                    }
                  } else if (!pausedFlag) {
                    await boundedLate(chrome.tabs.ungroup(tab.id)).catch(() => {});
                  }
                }
              } else if (!pausedFlag) {
                await boundedLate(chrome.tabs.ungroup(tab.id)).catch(() => {});
              }
            });
          },
          () => {}
        );
      };
      if (groupId != null) {
        if (tab.groupId !== groupId) {
          assertNotPausedSync();
          assertBoundNavGen(tab.id, ctx);
          const groupCall = chrome.tabs.group({ groupId, tabIds: [tab.id] });
          attachLateGroupCleanup(groupCall);
          await runGroupStep(groupCall, "group_existing");
          groupedHere = true;
          assertContextActive(ctx);
        }
      } else {
        assertNotPausedSync();
        assertBoundNavGen(tab.id, ctx);
        const groupCall = chrome.tabs.group(buildNewGroupOptions(tab));
        attachLateGroupCleanup(groupCall);
        groupId = await runGroupStep(groupCall, "group_new");
        groupedHere = true;
        assertContextActive(ctx);
        assertNotPausedSync();
        assertBoundNavGen(tab.id, ctx);
        await runGroupStep(chrome.tabGroups.update(groupId, { title, color, collapsed: false }), "update_new");
        visibleGroupTitle = title;
        assertContextActive(ctx);
      }

      const latestStoredTitle = ownership.getTitle(sid);
      let shouldWriteTitle = Boolean(customTitle) || !latestStoredTitle;
      const desiredGroupTitle = shouldWriteTitle ? title : latestStoredTitle;
      if (desiredGroupTitle && visibleGroupTitle !== desiredGroupTitle && groupId != null) {
        assertNotPausedSync();
        assertBoundNavGen(tab.id, ctx);
        if (prevTitle == null) {
          prevTitle = visibleGroupTitle;
        }
        myWinTitleGen = (groupTitleGen.get(winTitleKey) || 0) + 1;
        groupTitleGen.set(winTitleKey, myWinTitleGen);
        const syncCall = chrome.tabGroups.update(groupId, { title: desiredGroupTitle });
        syncCall.then(
          () => {
            titleUpdateResolved = true;
            if (!pausedFlag && groupAborted && prevTitle != null && groupId != null) {
              void locks.withLock(`group:${sid}:${tab.windowId}`, async () => {
                if (pausedFlag || groupTitleGen.get(winTitleKey) !== myWinTitleGen) return;
                const cur = await Promise.race([
                  chrome.tabGroups.get(groupId).catch(() => null),
                  new Promise((r) => setTimeout(() => r(null), 300))
                ]);
                if (!pausedFlag && cur && cur.title === desiredGroupTitle) {
                  await Promise.race([
                    chrome.tabGroups.update(groupId, { title: prevTitle }).catch(() => {}),
                    new Promise((r) => setTimeout(r, 300))
                  ]);
                }
              });
            }
          },
          () => {}
        );
        await runGroupStep(syncCall, "sync_group_title");
        updatedExistingTitle = true;
        visibleGroupTitle = desiredGroupTitle;
        appliedGroupTitle = desiredGroupTitle;
        if (shouldWriteTitle && myConfirmedTitleGen == null && (sessionConfirmedTitleGen.get(sid) || 0) === confirmedGenAtStart) {
          titleBeforeWrite = latestStoredTitle;
          myConfirmedTitleGen = confirmedGenAtStart + 1;
          sessionConfirmedTitleGen.set(sid, myConfirmedTitleGen);
        }
        assertContextActive(ctx);
      }
      if (shouldWriteTitle) {
        if (myConfirmedTitleGen == null) {
          if ((sessionConfirmedTitleGen.get(sid) || 0) === confirmedGenAtStart) {
            titleBeforeWrite = latestStoredTitle;
            myConfirmedTitleGen = confirmedGenAtStart + 1;
            sessionConfirmedTitleGen.set(sid, myConfirmedTitleGen);
          } else {
            // Another window already confirmed a newer title for this session; do not overwrite it.
            shouldWriteTitle = false;
          }
        } else if (sessionConfirmedTitleGen.get(sid) !== myConfirmedTitleGen) {
          // Another window already confirmed a newer title for this session; do not overwrite it.
          shouldWriteTitle = false;
        }
      }
      savedGroupMapping = true;
      if (shouldWriteTitle) {
        savedGroupTitle = true;
      }
      assertBoundNavGen(tab.id, ctx);
      assertSessionNotClosed(sid, sessionCloseGenAtGroupStart);
      const savedGroupOk = await runGroupStep(
        ownership.setGroup(sid, tab.windowId, groupId, shouldWriteTitle ? title : undefined, {
          shouldCommit: () => (sessionCloseGen.get(sid) || 0) === sessionCloseGenAtGroupStart
        }),
        "save_group"
      );
      if (!savedGroupOk) {
        assertSessionNotClosed(sid, sessionCloseGenAtGroupStart);
      }
      assertContextActive(ctx);
    } catch (err) {
      groupAborted = true;
      if (groupResolved) {
        groupedHere = true;
      }
      if (titleUpdateResolved) {
        updatedExistingTitle = true;
      }
      if (pausedFlag && groupedHere && groupId != null) {
        // Pause prevented ungrouping the tab; save the group mapping only if none exists yet so newer mappings are never overwritten.
        const curGroupId = ownership.getGroupId(sid, tab.windowId);
        if (curGroupId == null) {
          await Promise.race([
            ownership.setGroup(sid, tab.windowId, groupId, undefined).catch(() => {}),
            new Promise((r) => setTimeout(r, 300))
          ]);
        } else if (curGroupId !== groupId) {
          const curEntry = ownership.getTab(tab.id);
          if (curEntry && curEntry.sid === sid) {
            ownership.markPendingCleanup(tab.id);
            await persistPendingCleanupWithRetry(tab.id, {
              sid,
              origin: curEntry.origin,
              windowId: tab.windowId
            });
          }
        }
        if (err && typeof err === "object") {
          err.groupedDuringPause = true;
        }
        throw err;
      }
      const undoErrors = await undoGroupChanges();
      if (undoErrors.length > 0) {
        if (err instanceof BridgeError) {
          err.message = `${err.message} (undo errors: ${undoErrors.join("; ")})`;
        } else {
          throw new BridgeError(
            ERROR_CODES.INTERNAL,
            `${err?.message || err} (undo errors: ${undoErrors.join("; ")})`
          );
        }
      }
      throw err;
    }

    await notifyIndicator(tab.id, true, color);
    return {
      sessionId: sid,
      title: visibleGroupTitle || title,
      color,
      groupId,
      undo: (opts) => locks.withLock(`group:${sid}:${tab.windowId}`, () => undoGroupChanges(opts))
    };
  });
}

async function ensureDebugger(tabId, ctx = null) {
  assertContextActive(ctx);
  await assertNotPaused(ctx);
  assertContextActive(ctx);
  while (pendingDetaches.has(tabId) || pendingRawAttaches.has(tabId)) {
    const waiters = [];
    if (pendingDetaches.has(tabId)) {
      waiters.push(...pendingDetaches.get(tabId));
    }
    if (pendingRawAttaches.has(tabId)) {
      waiters.push(pendingRawAttaches.get(tabId));
    }
    const budgetLeft = ctx?.deadline ? Math.max(1, ctx.deadline - Date.now()) : 15000;
    await raceWithBudgetAndCancel(
      Promise.allSettled(waiters),
      ctx,
      budgetLeft,
      "__pending_detach_timeout__"
    ).catch((err) => {
      if (err?.message === "__pending_detach_timeout__") {
        throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out waiting for previous debugger transition to finish.");
      }
      throw err;
    });
    assertContextActive(ctx);
    await assertNotPaused(ctx);
    assertContextActive(ctx);
  }
  assertBoundNavGen(tabId, ctx);
  if (attachedTabs.has(tabId)) return;
  if (attachPromises.has(tabId)) {
    const existing = attachPromises.get(tabId);
    const budgetLeft = ctx?.deadline ? Math.max(1, ctx.deadline - Date.now()) : 30000;
    await raceWithBudgetAndCancel(existing, ctx, budgetLeft, "__attach_timeout__").catch((err) => {
      if (err?.message === "__attach_timeout__") {
        throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out waiting for debugger attach.");
      }
      throw err;
    });
    assertContextActive(ctx);
    return;
  }

  let attachedHere = false;
  let attachResolved = false;
  let attachAborted = false;
  const boundedDetach = () => detachTracked(tabId, 300);
  const runAttachStep = async (stepPromise, label) => {
    stepPromise.catch(() => {});
    const budgetLeft = ctx?.deadline ? Math.max(1, ctx.deadline - Date.now()) : 15000;
    try {
      return await raceWithBudgetAndCancel(stepPromise, ctx, budgetLeft, `__attach_step_timeout_${label}__`);
    } catch (err) {
      if (err?.message === `__attach_step_timeout_${label}__`) {
        throw new BridgeError(ERROR_CODES.TIMEOUT, `Timed out during debugger ${label}.`);
      }
      throw err;
    }
  };

  const p = (async () => {
    let detachGenAtAttach = 0;
    try {
      assertContextActive(ctx);
      assertNotPausedSync();
      assertBoundNavGen(tabId, ctx);
      tabLogs.delete(tabId);
      tabAttachTs.set(tabId, Date.now());
      try {
        const attachCall = chrome.debugger.attach({ tabId }, "1.3");
        const rawTrack = attachCall
          .then(
            async () => {
              attachResolved = true;
              if ((attachAborted || pausedFlag) && !attachedTabs.has(tabId)) {
                attachedTabs.add(tabId);
                await boundedDetach();
                if (pausedFlag && attachedTabs.has(tabId)) {
                  schedulePauseRetry();
                }
              }
            },
            () => {}
          )
          .finally(() => {
            if (pendingRawAttaches.get(tabId) === rawTrack) {
              pendingRawAttaches.delete(tabId);
            }
          });
        pendingRawAttaches.set(tabId, rawTrack);
        await runAttachStep(attachCall, "attach");
        detachGenAtAttach = ++globalDetachSeq;
        tabDetachGen.set(tabId, detachGenAtAttach);
        attachedHere = true;
      } catch (err) {
        if (err instanceof BridgeError) throw err;
        const msg = String(err?.message || err);
        if (msg.includes("Another debugger")) {
          throw new BridgeError(ERROR_CODES.DEBUGGER_BUSY, msg);
        }
        if (!msg.includes("Already attached")) {
          throw err;
        }
        detachGenAtAttach = ++globalDetachSeq;
        tabDetachGen.set(tabId, detachGenAtAttach);
      }

      assertContextActive(ctx);
      assertNotPausedSync();
      assertBoundNavGen(tabId, ctx);
      try {
        await runAttachStep(chrome.debugger.sendCommand({ tabId }, "Page.enable"), "Page.enable");
        assertContextActive(ctx);
        assertNotPausedSync();
        assertBoundNavGen(tabId, ctx);
        await runAttachStep(chrome.debugger.sendCommand({ tabId }, "Runtime.enable"), "Runtime.enable");
      } catch (err) {
        if (err instanceof BridgeError) throw err;
        attachedTabs.add(tabId);
        await boundedDetach();
        attachedHere = false;
        throw new BridgeError(
          ERROR_CODES.INTERNAL,
          `Failed to enable Page/Runtime debugger domains: ${err?.message || err}`
        );
      }

      assertContextActive(ctx);
      assertNotPausedSync();
      assertBoundNavGen(tabId, ctx);
      try {
        await runAttachStep(chrome.debugger.sendCommand({ tabId }, "Network.enable"), "Network.enable");
        delete getTabLogStore(tabId).networkWarning;
      } catch (err) {
        if (
          err instanceof BridgeError &&
          (err.code === ERROR_CODES.CANCELLED || err.code === ERROR_CODES.TIMEOUT || err.code === ERROR_CODES.PAUSED)
        ) {
          throw err;
        }
        const store = getTabLogStore(tabId);
        store.networkWarning = `Network.enable failed: ${err?.message || err}`;
      }

      assertContextActive(ctx);
      assertBoundNavGen(tabId, ctx);
      const postSettings = await getSettings(ctx);
      if (!postSettings.enabled || pausedFlag) {
        attachedTabs.add(tabId);
        await boundedDetach();
        attachedHere = false;
        throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
      }
      assertContextActive(ctx);
      assertBoundNavGen(tabId, ctx);
      if (tabDetachGen.get(tabId) !== detachGenAtAttach) {
        attachedHere = false;
        throw new BridgeError(ERROR_CODES.TAB_GONE, "Debugger detached during initialization.");
      }

      attachedTabs.add(tabId);
    } catch (err) {
      attachAborted = true;
      if (attachResolved) {
        attachedHere = true;
      }
      if (attachedHere && !attachedTabs.has(tabId)) {
        attachedTabs.add(tabId);
        await boundedDetach();
      }
      if (attachPromises.get(tabId) === p) {
        attachPromises.delete(tabId);
      }
      throw err;
    }
  })().finally(() => {
    if (attachPromises.get(tabId) === p) {
      attachPromises.delete(tabId);
    }
  });
  p.catch(() => {});

  attachPromises.set(tabId, p);
  const budgetLeft = ctx?.deadline ? Math.max(1, ctx.deadline - Date.now()) : 30000;
  try {
    await raceWithBudgetAndCancel(p, ctx, budgetLeft, "__attach_timeout__");
  } catch (err) {
    if (err?.message === "__attach_timeout__") {
      throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out waiting for debugger attach.");
    }
    throw err;
  }
}

function triggerContextAbort(ctx, code = ERROR_CODES.CANCELLED, message = "Request cancelled.") {
  if (!ctx || ctx.aborted) return;
  ctx.aborted = true;
  ctx.abortError = new BridgeError(code, message);
  if (ctx.abortFns) {
    for (const fn of ctx.abortFns) {
      try {
        fn(ctx.abortError);
      } catch {
        // ignore
      }
    }
    ctx.abortFns.clear();
  }
}

function isContextActive(ctx) {
  if (!ctx) return true;
  if (ctx.disconnected || (ctx.socket && ws !== ctx.socket)) return false;
  if (ctx.aborted) return false;
  if (ctx.deadline && Date.now() >= ctx.deadline) return false;
  return true;
}

function assertContextActive(ctx) {
  if (!ctx) return;
  if (ctx.disconnected || (ctx.socket && ws !== ctx.socket)) {
    throw new BridgeError(ERROR_CODES.CANCELLED, "Bridge connection closed.");
  }
  if (ctx.aborted || (ctx.id && ctx.socketState?.cancelledTokens.has(ctx.id))) {
    throw ctx.abortError || new BridgeError(ERROR_CODES.CANCELLED, "Request cancelled.");
  }
  if (ctx.deadline && Date.now() > ctx.deadline) {
    throw new BridgeError(ERROR_CODES.TIMEOUT, "Request deadline exceeded.");
  }
}

function sleepWithCancel(ms, ctx) {
  assertContextActive(ctx);
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let abortFn = null;
    const timer = setTimeout(() => {
      if (abortFn && ctx?.abortFns) ctx.abortFns.delete(abortFn);
      resolve();
    }, ms);
    if (ctx?.abortFns) {
      abortFn = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      ctx.abortFns.add(abortFn);
    }
  });
}

function raceWithBudgetAndCancel(promise, ctx, ms, timeoutMessage = "__bg_shot_timeout__") {
  assertContextActive(ctx);
  let timer = null;
  let abortFn = null;
  const guard = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(timeoutMessage)), ms);
    if (ctx && ctx.abortFns) {
      abortFn = (err) => rej(err);
      ctx.abortFns.add(abortFn);
    }
  });
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer);
    if (abortFn && ctx?.abortFns) ctx.abortFns.delete(abortFn);
  });
}

async function cdp(tabId, method, params = {}, ctx = null, opts = null) {
  assertContextActive(ctx);
  const settings = await getSettings(ctx);
  if (!settings.enabled) {
    throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
  }
  if (opts?.requireEvaluate && !settings.evaluateEnabled) {
    throw new BridgeError(
      ERROR_CODES.EVALUATE_DISABLED,
      "JavaScript evaluation is disabled in the CDPDeck extension popup."
    );
  }
  if (opts?.requireFileUpload && !settings.fileUploadEnabled) {
    throw new BridgeError(
      ERROR_CODES.FILE_UPLOAD_DISABLED,
      "Local file upload is disabled in the CDPDeck extension popup."
    );
  }
  if (ctx?.boundTabId === tabId && (tabNavGen.get(tabId) || 0) !== ctx.boundNavGen) {
    throw new BridgeError(ERROR_CODES.STALE_REF, "Tab navigated before debugger attach; retry against updated page.");
  }
  await ensureDebugger(tabId, ctx);
  if (ctx?.boundTabId === tabId) {
    ownership.assertOwned(tabId, ctx.boundSid);
    let liveTab;
    try {
      const tabGet = chrome.tabs.get(tabId);
      tabGet.catch(() => {});
      const budgetLeft = ctx.deadline ? Math.max(1, ctx.deadline - Date.now()) : 15000;
      liveTab = await raceWithBudgetAndCancel(tabGet, ctx, budgetLeft, "__cdp_tab_get_timeout__");
    } catch (err) {
      if (err?.message === "__cdp_tab_get_timeout__") {
        throw new BridgeError(ERROR_CODES.TIMEOUT, `Timed out checking tab ${tabId}.`);
      }
      if (err instanceof BridgeError) throw err;
      await boundedRelease(tabId, ctx);
      throw new BridgeError(ERROR_CODES.TAB_GONE, `Tab ${tabId} no longer exists.`);
    }
    assertTabAllowed(liveTab, { allowBlank: Boolean(ctx.boundAllowBlank) });
  }
  const after = await getSettings(ctx);
  if (!after.enabled || pausedFlag) {
    throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
  }
  if (opts?.requireEvaluate && !after.evaluateEnabled) {
    throw new BridgeError(
      ERROR_CODES.EVALUATE_DISABLED,
      "JavaScript evaluation is disabled in the CDPDeck extension popup."
    );
  }
  if (opts?.requireFileUpload && !after.fileUploadEnabled) {
    throw new BridgeError(
      ERROR_CODES.FILE_UPLOAD_DISABLED,
      "Local file upload is disabled in the CDPDeck extension popup."
    );
  }
  assertContextActive(ctx);
  assertNotPausedSync();
  if (ctx?.boundTabId === tabId) {
    ownership.assertOwned(tabId, ctx.boundSid);
    if ((tabNavGen.get(tabId) || 0) !== ctx.boundNavGen) {
      throw new BridgeError(ERROR_CODES.STALE_REF, "Tab navigated during operation; retry against updated page.");
    }
  }
  if (opts?.onDispatched) opts.onDispatched();
  const sendPromise = chrome.debugger.sendCommand({ tabId }, method, params);
  if (!ctx) return sendPromise;
  sendPromise.catch(() => {});
  const budgetLeft = ctx.deadline ? Math.max(1, ctx.deadline - Date.now()) : 30000;
  try {
    return await raceWithBudgetAndCancel(sendPromise, ctx, budgetLeft, "__cdp_timeout__");
  } catch (err) {
    if (err?.message === "__cdp_timeout__") {
      throw new BridgeError(ERROR_CODES.TIMEOUT, `CDP command ${method} timed out.`);
    }
    throw err;
  }
}

async function withFocusEmulation(tabId, ctx, fn) {
  if (!focusEmulatedTabs.has(tabId)) {
    const startGen = tabNavGen.get(tabId) || 0;
    try {
      await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }, ctx);
      if (attachedTabs.has(tabId) && (tabNavGen.get(tabId) || 0) === startGen) {
        focusEmulatedTabs.add(tabId);
      }
    } catch (err) {
      if (
        err instanceof BridgeError &&
        (err.code === ERROR_CODES.CANCELLED ||
          err.code === ERROR_CODES.PAUSED ||
          err.code === ERROR_CODES.STALE_REF ||
          err.code === ERROR_CODES.URL_BLOCKED ||
          err.code === ERROR_CODES.TAB_GONE ||
          err.code === ERROR_CODES.TAB_NOT_OWNED)
      ) {
        throw err;
      }
    }
  }
  return fn();
}

async function ensureSurfacePrimed(tabId, ctx) {
  const gen = tabNavGen.get(tabId) || 0;
  if (primedTabs.get(tabId) === gen) return;
  try {
    await Promise.race([
      cdp(
        tabId,
        "Page.captureScreenshot",
        { format: "jpeg", quality: 10, fromSurface: true },
        ctx
      ),
      new Promise((_, rej) => setTimeout(() => rej(new Error("prime_timeout")), 3000))
    ]);
    if ((tabNavGen.get(tabId) || 0) === gen && attachedTabs.has(tabId)) {
      primedTabs.set(tabId, gen);
    }
  } catch (err) {
    if (err instanceof BridgeError && (err.code === ERROR_CODES.CANCELLED || err.code === ERROR_CODES.PAUSED)) {
      throw err;
    }
    // Non-fatal; do not mark primed on failure
  }
}

async function pauseAndDetachAll(myPauseGen = pauseSettingGen) {
  if (pauseRetryTimer) {
    clearTimeout(pauseRetryTimer);
    pauseRetryTimer = null;
  }
  const inflight = Array.from(attachPromises.values());
  if (inflight.length > 0) {
    await Promise.race([Promise.allSettled(inflight), new Promise((r) => setTimeout(r, 500))]);
  }
  if (!pausedFlag || pauseSettingGen !== myPauseGen) {
    return { ok: true, remainingAttached: [], errors: [], superseded: true };
  }
  await stopAllRecordings({ reason: "paused", notifyLeader: true, stopCdp: true });
  clearAllMonitorSubscriptions();
  screencastTabs.clear();
  syncAllMonitorPorts({ startStream: false });
  const ids = getTrackedDebuggerTabs();
  focusEmulatedTabs.clear();
  const failedTabs = [];
  await Promise.allSettled(
    ids.map(async (tabId) => {
      if (!pausedFlag || pauseSettingGen !== myPauseGen) return;
      bumpNavGen(tabId);
      let detached = false;
      let detachError = null;
      const existingDet = pendingDetaches.get(tabId);
      if (existingDet && existingDet.size > 0) {
        const waitExisting = Promise.allSettled(Array.from(existingDet));
        await Promise.race([waitExisting, new Promise((r) => setTimeout(r, 500))]);
        detached = !attachedTabs.has(tabId) && !pendingDetaches.has(tabId);
        if (!detached) {
          detachError = "Previous debugger detach still pending.";
        }
      } else {
        const res = await detachTracked(tabId, 500);
        detached = Boolean(res?.detached);
        detachError = res?.error || null;
      }
      if (detached) {
        await notifyIndicator(tabId, false);
      } else {
        failedTabs.push({
          tabId,
          error: detachError || "Debugger detach failed."
        });
      }
    })
  );
  if (!pausedFlag || pauseSettingGen !== myPauseGen) {
    return { ok: true, remainingAttached: [], errors: [], superseded: true };
  }
  const ownedTabs = Object.keys(ownership.snapshotState().tabs).map((idStr) => Number(idStr));
  const trackedSet = new Set(getTrackedDebuggerTabs());
  await Promise.allSettled(
    ownedTabs.filter((id) => !trackedSet.has(id)).map((id) => notifyIndicator(id, false))
  );
  if (!pausedFlag || pauseSettingGen !== myPauseGen) {
    return { ok: true, remainingAttached: [], errors: [], superseded: true };
  }
  const remainingAttached = getTrackedDebuggerTabs();
  if (remainingAttached.length > 0) {
    schedulePauseRetry(myPauseGen);
  }
  return {
    ok: remainingAttached.length === 0,
    remainingAttached,
    errors: failedTabs.filter((f) => remainingAttached.includes(f.tabId))
  };
}

function invalidateTabRefs(tabId) {
  tabRefGen.set(tabId, (tabRefGen.get(tabId) || 0) + 1);
  if (refGensLoaded) {
    void saveRefGens();
  }
}

async function ungroupTabBeforeRemove(tabId, ctx = null, label = "ungroup_before_remove", timeoutMs = 800) {
  if (typeof chrome?.tabs?.ungroup !== "function") return;
  const ungroupPromise = Promise.resolve().then(() => chrome.tabs.ungroup(tabId));
  ungroupPromise.catch(() => {});
  const bounded = Promise.race([
    ungroupPromise,
    new Promise((resolve) => setTimeout(resolve, timeoutMs))
  ]);
  try {
    await runCtxStorage(bounded, ctx, label, timeoutMs);
  } catch (err) {
    if (
      err instanceof BridgeError &&
      (err.code === ERROR_CODES.CANCELLED || err.code === ERROR_CODES.PAUSED)
    ) {
      throw err;
    }
    // Best-effort: never let ungroup failures block tab removal.
  }
}

async function releaseAttachedTab(
  tabId,
  ctx = null,
  { forceUngroup = false, strict = false, expectedGroupId = null } = {}
) {
  bumpNavGen(tabId);
  const runBounded = async (p) => {
    const safe = p.catch(() => {});
    await Promise.race([safe, new Promise((r) => setTimeout(r, 300))]);
  };
  // Wait for any in-flight attach/detach before detaching and ungrouping in strict mode.
  if (strict && (pendingRawAttaches.has(tabId) || attachPromises.has(tabId) || pendingDetaches.has(tabId))) {
    const waiters = [];
    if (pendingRawAttaches.has(tabId)) waiters.push(pendingRawAttaches.get(tabId));
    if (attachPromises.has(tabId)) waiters.push(attachPromises.get(tabId));
    if (pendingDetaches.has(tabId)) waiters.push(...pendingDetaches.get(tabId));
    await raceWithBudgetAndCancel(
      Promise.allSettled(waiters),
      ctx,
      500,
      "__release_wait_timeout__"
    ).catch((err) => {
      if (err?.message === "__release_wait_timeout__") return;
      throw err;
    });
    assertContextActive(ctx);
    if (pendingRawAttaches.has(tabId) || attachPromises.has(tabId) || pendingDetaches.has(tabId)) {
      throw new BridgeError(
        ERROR_CODES.INTERNAL,
        `Debugger attach/detach is still in progress for tab ${tabId}; retry release.`
      );
    }
  }
  assertContextActive(ctx);
  if (!forceUngroup && pausedFlag) {
    throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
  }
  // Detach BEFORE ungrouping so a detach failure leaves the tab in its group for retry.
  if (attachedTabs.has(tabId)) {
    const detRes = await detachTracked(tabId, strict ? 500 : 300);
    if (strict && !detRes?.detached) {
      throw new BridgeError(ERROR_CODES.INTERNAL, detRes?.error || `Failed to detach debugger for tab ${tabId}.`);
    }
  }
  assertContextActive(ctx);
  if (!forceUngroup && pausedFlag) {
    throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
  }
  if (forceUngroup || !pausedFlag) {
    if (strict) {
      // Always persist pendingPauseCleanup durably BEFORE ungrouping so retries never skip an uncommitted write.
      const curEntry = ownership.getTab(tabId);
      if (curEntry) {
        await runCtxStorage(
          ownership.registerTab(tabId, {
            sid: curEntry.sid,
            origin: curEntry.origin,
            windowId: curEntry.windowId,
            lastUsed: typeof curEntry.lastUsed === "number" ? curEntry.lastUsed : 0,
            pendingPauseCleanup: true
          }),
          ctx,
          "mark_pending_release",
          1000
        );
        assertContextActive(ctx);
        if (!forceUngroup && pausedFlag) {
          throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
        }
      }
      if (expectedGroupId != null) {
        // Re-verify live group membership right before ungrouping so a user move during detach/storage never releases a moved tab.
        const latestTab = await runCtxStorage(chrome.tabs.get(tabId), ctx, "release_recheck_group", 1000).catch((e) => {
          if (String(e?.message || e).includes("No tab with id")) return null;
          throw e;
        });
        if (!latestTab) {
          // Tab already closed; proceed to release ownership cleanly.
        } else if (latestTab.groupId !== expectedGroupId) {
          return { skippedMoved: true };
        }
      }
      try {
        await runCtxStorage(chrome.tabs.ungroup(tabId), ctx, "release_ungroup", 1000);
      } catch (err) {
        const msg = String(err?.message || err);
        if (!msg.includes("No tab with id") && !msg.includes("not in a group")) {
          throw err;
        }
      }
    } else {
      await runBounded(chrome.tabs.ungroup(tabId));
    }
  }
  tabLogs.delete(tabId);
  tabRefGen.set(tabId, (tabRefGen.get(tabId) || 0) + 1);
  if (refGensLoaded) {
    await runBounded(saveRefGensStrict());
  }
  cancelPendingCleanupRetry(tabId);
  try {
    if (strict) {
      try {
        await runCtxStorage(
          ownership.release(tabId, { markPendingOnRollback: true, force: true }),
          ctx,
          "strict_release_ownership",
          2000
        );
      } catch (relErr) {
        // Tab was already ungrouped; mark pendingPauseCleanup in memory so Popup Close can still find and retry it.
        ownership.markPendingCleanup(tabId);
        throw relErr;
      }
    } else {
      await boundedRelease(tabId, null);
    }
  } finally {
    await notifyIndicator(tabId, false);
  }
  assertContextActive(ctx);
}

async function waitForTabComplete(tabId, timeoutMs = 15000, ctx = null) {
  const classifyCtxError = (err) =>
    err instanceof BridgeError && err.code === ERROR_CODES.TIMEOUT
      ? { tab: null, timedOut: true, gone: false, cancelled: false, deadlineExceeded: true }
      : { tab: null, timedOut: false, gone: false, cancelled: true, deadlineExceeded: false };

  try {
    assertContextActive(ctx);
  } catch (err) {
    return classifyCtxError(err);
  }

  return new Promise((resolve) => {
    let settled = false;
    let lastKnownTab = null;
    let abortFn = null;
    let timer = null;
    let pollTimer = null;

    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (abortFn && ctx?.abortFns) {
        ctx.abortFns.delete(abortFn);
        abortFn = null;
      }
    };

    const resolveOnce = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishOnComplete = async () => {
      if (settled) return;
      try {
        const latest = await chrome.tabs.get(tabId);
        if (settled) return;
        lastKnownTab = latest;
        if (latest.status !== "complete") return;
        try {
          assertContextActive(ctx);
        } catch (err) {
          resolveOnce(classifyCtxError(err));
          return;
        }
        resolveOnce({ tab: latest, timedOut: false, gone: false, cancelled: false, deadlineExceeded: false });
      } catch {
        if (settled) return;
        resolveOnce({ tab: null, timedOut: false, gone: true, cancelled: false, deadlineExceeded: false });
      }
    };

    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") {
        void finishOnComplete();
      }
    };
    const onRemoved = (id) => {
      if (id === tabId) {
        resolveOnce({ tab: null, timedOut: false, gone: true, cancelled: false, deadlineExceeded: false });
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (ctx?.abortFns) {
      abortFn = (err) => resolveOnce(classifyCtxError(err));
      ctx.abortFns.add(abortFn);
    }

    const budget = ctx?.deadline ? Math.max(0, Math.min(timeoutMs, ctx.deadline - Date.now())) : timeoutMs;
    timer = setTimeout(() => {
      const deadlineExceeded = Boolean(ctx?.deadline && Date.now() >= ctx.deadline);
      resolveOnce({
        tab: deadlineExceeded ? null : lastKnownTab,
        timedOut: true,
        gone: false,
        cancelled: false,
        deadlineExceeded
      });
    }, budget);
    pollTimer = setInterval(() => {
      try {
        assertContextActive(ctx);
      } catch (err) {
        resolveOnce(classifyCtxError(err));
      }
    }, 200);

    chrome.tabs
      .get(tabId)
      .then((current) => {
        if (settled) return;
        lastKnownTab = current;
        try {
          assertContextActive(ctx);
        } catch (err) {
          resolveOnce(classifyCtxError(err));
          return;
        }
        if (current.status === "complete") {
          resolveOnce({ tab: current, timedOut: false, gone: false, cancelled: false, deadlineExceeded: false });
        }
      })
      .catch(() => {
        if (settled) return;
        resolveOnce({ tab: null, timedOut: false, gone: true, cancelled: false, deadlineExceeded: false });
      });
  });
}

async function resolveOwnedTabId(params, { ctx = null, deadline = null } = {}) {
  assertContextActive(ctx);
  if (deadline && Date.now() >= deadline) {
    throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out resolving session tab.");
  }
  const sid = validateSessionId(params.sessionId);
  if (typeof params.tabId === "number") {
    ownership.assertOwned(params.tabId, sid);
    return params.tabId;
  }

  while (true) {
    assertContextActive(ctx);
    if (deadline && Date.now() >= deadline) {
      throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out resolving session tab.");
    }
    const candidateId = ownership.pickDefaultTab(sid);
    if (candidateId == null) {
      throw new BridgeError(
        ERROR_CODES.NO_SESSION_TAB,
        `No tab found for session "${sid}". Call tab(action="open") or tab(action="attach") first.`
      );
    }
    const tabGet = chrome.tabs.get(candidateId);
    tabGet.catch(() => {});
    try {
      if (ctx || deadline) {
        const effDeadline =
          deadline && ctx?.deadline
            ? Math.min(deadline, ctx.deadline)
            : deadline || ctx?.deadline || Date.now() + 15000;
        const budgetLeft = effDeadline - Date.now();
        if (budgetLeft <= 0) {
          throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out resolving session tab.");
        }
        await raceWithBudgetAndCancel(tabGet, ctx, budgetLeft, "__resolve_tab_timeout__");
      } else {
        await tabGet;
      }
      assertContextActive(ctx);
      if (deadline && Date.now() >= deadline) {
        throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out resolving session tab.");
      }
      return candidateId;
    } catch (err) {
      if (err?.message === "__resolve_tab_timeout__") {
        throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out resolving session tab.");
      }
      if (err instanceof BridgeError) {
        throw err;
      }
      const relPromise = ownership.release(candidateId);
      relPromise.catch(() => {});
      if (ctx || deadline) {
        const effDeadline =
          deadline && ctx?.deadline
            ? Math.min(deadline, ctx.deadline)
            : deadline || ctx?.deadline || Date.now() + 15000;
        const relBudget = effDeadline - Date.now();
        if (relBudget <= 0) {
          throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out resolving session tab.");
        }
        try {
          await raceWithBudgetAndCancel(relPromise, ctx, relBudget, "__resolve_release_timeout__");
        } catch (relErr) {
          if (relErr?.message === "__resolve_release_timeout__") {
            throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out resolving session tab.");
          }
          throw relErr;
        }
      } else {
        await relPromise;
      }
    }
  }
}

async function withOwnedTab(params, { allowBlank = false, bindDocument = true, ctx = null } = {}, fn) {
  assertContextActive(ctx);
  const sid = validateSessionId(params.sessionId);
  const tabId = await resolveOwnedTabId(params, { ctx });
  return locks.withLock(`tab:${tabId}`, async () => {
    assertContextActive(ctx);
    await assertNotPaused(ctx);
    assertContextActive(ctx);
    ownership.assertOwned(tabId, sid);
    const navGenAtValidate = tabNavGen.get(tabId) || 0;
    let tab;
    try {
      const tabGet = chrome.tabs.get(tabId);
      tabGet.catch(() => {});
      if (ctx) {
        const budgetLeft = ctx.deadline ? Math.max(1, ctx.deadline - Date.now()) : 15000;
        tab = await raceWithBudgetAndCancel(tabGet, ctx, budgetLeft, "__with_owned_tab_get_timeout__");
      } else {
        tab = await tabGet;
      }
    } catch (err) {
      if (err?.message === "__with_owned_tab_get_timeout__") {
        throw new BridgeError(ERROR_CODES.TIMEOUT, `Timed out checking tab ${tabId}.`);
      }
      if (err instanceof BridgeError) throw err;
      await boundedRelease(tabId, ctx);
      throw new BridgeError(ERROR_CODES.TAB_GONE, `Tab ${tabId} no longer exists.`);
    }
    assertTabAllowed(tab, { allowBlank });
    const touchPromise = ownership.touchTab(tab.id, tab.windowId);
    touchPromise.catch(() => {});
    if (ctx) {
      const budgetLeft = ctx.deadline ? Math.max(1, ctx.deadline - Date.now()) : 15000;
      try {
        await raceWithBudgetAndCancel(touchPromise, ctx, budgetLeft, "__touch_tab_timeout__");
      } catch (err) {
        if (err?.message === "__touch_tab_timeout__") {
          throw new BridgeError(ERROR_CODES.TIMEOUT, `Timed out updating tab ${tab.id} state.`);
        }
        throw err;
      }
    } else {
      await touchPromise;
    }
    if (ctx && bindDocument) {
      if ((tabNavGen.get(tab.id) || 0) !== navGenAtValidate) {
        throw new BridgeError(ERROR_CODES.STALE_REF, "Tab navigated before operation started; retry against updated page.");
      }
      ctx.boundTabId = tab.id;
      ctx.boundSid = sid;
      ctx.boundAllowBlank = allowBlank;
      ctx.boundNavGen = navGenAtValidate;
    }
    return fn(tab, sid);
  });
}

function resolveRefOrSelector(tabId, params) {
  if (params.ref !== undefined && params.ref !== null && String(params.ref).trim() !== "") {
    const refStr = String(params.ref).trim();
    const m = /^g(\d+)e(\d+)$/.exec(refStr);
    const currentGen = tabRefGen.get(tabId) || 0;
    if (!m || Number(m[1]) !== currentGen) {
      throw new BridgeError(
        ERROR_CODES.STALE_REF,
        `Ref "${refStr}" is stale (current generation: g${currentGen}). Run snapshot again.`
      );
    }
    return {
      isRef: true,
      ref: refStr,
      selector: `[data-agy-ref="${refStr}"]`
    };
  }
  const sel = typeof params.selector === "string" ? params.selector.trim() : "";
  if (!sel) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Provide either ref (e.g. 'g1e1') or selector.");
  }
  return { isRef: false, ref: null, selector: sel };
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    bumpNavGen(tabId);
  }
  if (changeInfo.url && (activeRecordings.has(tabId) || monitorSubscribersByTab.has(tabId))) {
    try {
      assertAllowedUrl(changeInfo.url, { allowBlank: false });
    } catch {
      unsubscribeMonitorsForTab(tabId);
      void stopTabRecording(tabId, { reason: "url_blocked", notifyLeader: true, stopCdp: true });
      void releaseScreencastIfUnused(tabId, { stopCdp: true });
      syncAllMonitorPorts({ startStream: !pausedFlag });
    }
  }
  if (changeInfo.status === "complete") {
    const entry = ownership.getTab(tabId);
    if (entry) {
      void notifyIndicator(tabId, true, hashSessionColor(entry.sid));
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const removedSid = ownership.getTab(tabId)?.sid || null;
  unsubscribeMonitorsForTab(tabId);
  panelSubscribersByTab.delete(tabId);
  latestScreencastFrameByTab.delete(tabId);
  wakePanelFrameWaiters(tabId);
  screencastTabs.delete(tabId);
  if (lastActiveTabId === tabId) lastActiveTabId = null;
  void stopTabRecording(tabId, { reason: "tab_closed", notifyLeader: true, stopCdp: false });
  cancelPendingCleanupRetry(tabId);
  attachedTabs.delete(tabId);
  tabDetachGen.delete(tabId);
  tabAttachTs.delete(tabId);
  bumpNavGen(tabId);
  tabNavGen.delete(tabId);
  indicatorSeq.delete(tabId);
  tabLogs.delete(tabId);
  tabRefGen.delete(tabId);
  if (refGensLoaded) {
    void saveRefGens();
  } else {
    removedBeforeRefGenLoad.add(tabId);
  }
  void ownership.release(tabId).finally(() => {
    syncAllMonitorPorts({ startStream: !pausedFlag });
    if (removedSid) {
      void maybeAutoCloseSessionMonitor(removedSid);
    }
  });
});

chrome.windows.onRemoved.addListener((windowId) => {
  for (const [key, wid] of Array.from(monitorWindowsByKey.entries())) {
    if (wid === windowId) {
      monitorWindowsByKey.delete(key);
    }
  }
});

chrome.tabGroups.onRemoved.addListener((group) => {
  void ownership.removeGroupId(group.id);
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId != null) {
    unsubscribeMonitorsForTab(source.tabId);
    screencastTabs.delete(source.tabId);
    void stopTabRecording(source.tabId, { reason: "debugger_detached", notifyLeader: true, stopCdp: false });
    if (tabDetachGen.has(source.tabId) || attachedTabs.has(source.tabId) || attachPromises.has(source.tabId)) {
      tabDetachGen.set(source.tabId, ++globalDetachSeq);
    }
    attachedTabs.delete(source.tabId);
    tabAttachTs.delete(source.tabId);
    tabLogs.delete(source.tabId);
    bumpNavGen(source.tabId);
    void notifyIndicator(source.tabId, false);
    syncAllMonitorPorts({ startStream: false });
  }
});

// ---- Cold-start Initialization & Reconciliation ----

let initGen = 0;

async function init(myGen) {
  await chrome.storage.local.remove("fullCdp").catch(() => {});
  if (initGen !== myGen) return;
  await ownership.load({ shouldApply: () => initGen === myGen });
  if (initGen !== myGen) return;
  await loadRefGens(myGen);
  if (initGen !== myGen) return;
  let coldBrowserStart = false;
  if (chrome.storage.session) {
    const res = await runCtxStorage(
      chrome.storage.session.get("cdpdeckBrowserBooted"),
      null,
      "init_boot_marker",
      2000
    );
    if (initGen !== myGen) return;
    if (!res?.cdpdeckBrowserBooted) {
      coldBrowserStart = true;
    }
  }
  const [tabs, groups] = await runCtxStorage(
    Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})]),
    null,
    "init_query",
    5000
  );
  if (initGen !== myGen) return;
  const tabInfoMap = new Map(tabs.map((t) => [t.id, { windowId: t.windowId, groupId: t.groupId }]));
  await runCtxStorage(
    ownership.reconcile(
      tabs.map((t) => t.id),
      groups.map((g) => g.id),
      tabInfoMap,
      { coldBrowserStart, requireGroupMatch: true }
    ),
    null,
    "init_reconcile",
    5000
  );
  if (initGen !== myGen) return;
  try {
    const pauseGenBefore = pauseSettingGen;
    const initSettings = await runCtxStorage(getSettings(), null, "init_settings", 2000);
    if (initGen === myGen && pauseSettingGen === pauseGenBefore) {
      pausedFlag = !initSettings.enabled;
      lastCommittedPaused = pausedFlag;
    }
  } catch {
    // ignore; getSettings will still be checked per command
  }
  if (initGen !== myGen) return;
  if (chrome.storage.session) {
    await runCtxStorage(
      chrome.storage.session.set({ cdpdeckBrowserBooted: true }),
      null,
      "init_boot_marker_write",
      2000
    );
  }
  if (initGen !== myGen) return;
  void connectWs();
}

let readyPromise = null;

function ensureReady() {
  if (!readyPromise) {
    const myGen = ++initGen;
    readyPromise = runCtxStorage(init(myGen), null, "init", 10000).catch((err) => {
      if (initGen === myGen) {
        initGen += 1;
      }
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

void ensureReady().catch(() => {});

// ---- Command Handlers ----

const PAUSE_EXEMPT_METHODS = new Set([
  "ping",
  "monitor_open",
  "monitor_close",
  "monitor_status",
  "panel_state",
  "panel_control",
  "panel_input"
]);

async function handleCommand(method, params = {}, ctx = null) {
  await runCtxStorage(ensureReady(), ctx, "init_ready", 10000);
  assertContextActive(ctx);

  const settings = await getSettings(ctx);
  if (!settings.enabled && !PAUSE_EXEMPT_METHODS.has(method)) {
    throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
  }

  switch (method) {
    case "ping":
      return {
        ok: true,
        version: chrome.runtime.getManifest?.().version_name || chrome.runtime.getManifest?.().version || "0.4.0-dev",
        protocol: BRIDGE_PROTOCOL_VERSION,
        enabled: settings.enabled,
        evaluateEnabled: settings.evaluateEnabled,
        fileUploadEnabled: settings.fileUploadEnabled
      };

    case "list_tabs": {
      const sid = validateSessionId(params.sessionId);
      const all = Boolean(params.all);
      const groups = await chrome.tabGroups.query({});
      const groupById = new Map(groups.map((g) => [g.id, g]));
      const allTabs = await chrome.tabs.query({});
      const ownedSet = new Set(ownership.getSessionTabs(sid).map((e) => e.tabId));

      const filtered = allTabs.filter((t) => {
        if (t.incognito) return false;
        return all ? true : ownedSet.has(t.id);
      });

      return {
        tabs: filtered.map((t) => {
          const g = groupById.get(t.groupId);
          const ownerEntry = ownership.getTab(t.id);
          return {
            tabId: t.id,
            windowId: t.windowId,
            title: t.title || "",
            url: redactUrl(t.url || ""),
            active: t.active,
            owned: ownerEntry ? ownerEntry.sid === sid : false,
            origin: ownerEntry?.sid === sid ? ownerEntry.origin : null,
            groupTitle: g ? g.title : null,
            groupColor: g ? g.color : null,
            attached: attachedTabs.has(t.id)
          };
        })
      };
    }

    case "open_tab": {
      const sid = validateSessionId(params.sessionId);
      const mySessionCloseGen = sessionCloseGen.get(sid) || 0;
      const hasUrl = typeof params.url === "string" && params.url.trim().length > 0;
      const url = hasUrl ? assertAllowedUrl(params.url, { allowBlank: false }) : "about:blank";
      const active = Boolean(params.active);

      const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
      const targetWin = windows.find((w) => !w.incognito && w.focused) || windows.find((w) => !w.incognito);
      if (!targetWin) {
        throw new BridgeError(ERROR_CODES.INTERNAL, "No non-incognito Chrome window available.");
      }

      assertContextActive(ctx);
      await assertNotPaused(ctx);
      assertSessionNotClosed(sid, mySessionCloseGen);
      activeSessionRegistrations.set(sid, (activeSessionRegistrations.get(sid) || 0) + 1);
      let tab;
      try {
        tab = await chrome.tabs.create({ url, active, windowId: targetWin.id });
      } catch (err) {
        const rem = (activeSessionRegistrations.get(sid) || 1) - 1;
        if (rem <= 0) activeSessionRegistrations.delete(sid);
        else activeSessionRegistrations.set(sid, rem);
        throw err;
      }
      return locks.withLock(`tab:${tab.id}`, async () => {
        const myReleaseGen = tabReleaseGen.get(tab.id) || 0;
        const existingOwner = ownership.getTab(tab.id);
        if (existingOwner && existingOwner.sid !== sid) {
          const rem = (activeSessionRegistrations.get(sid) || 1) - 1;
          if (rem <= 0) activeSessionRegistrations.delete(sid);
          else activeSessionRegistrations.set(sid, rem);
          throw new BridgeError(ERROR_CODES.TAB_NOT_OWNED, "Tab was claimed by another session during creation.");
        }
        let meta = null;
        const cleanupCreatedTab = async ({ removeTab = true } = {}) => {
          const curOwner = ownership.getTab(tab.id);
          if (!curOwner || curOwner.sid === sid) {
            const tabStillOpenDueToPause = removeTab && pausedFlag;
            if (removeTab && !pausedFlag) {
              if (typeof chrome?.tabs?.ungroup === "function") {
                await Promise.race([chrome.tabs.ungroup(tab.id).catch(() => {}), new Promise((r) => setTimeout(r, 200))]);
              }
              await Promise.race([chrome.tabs.remove(tab.id).catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
            }
            if (attachedTabs.has(tab.id)) {
              await detachTracked(tab.id, 300);
            }
            bumpNavGen(tab.id);
            tabLogs.delete(tab.id);
            invalidateTabRefs(tab.id);
            if (tabStillOpenDueToPause) {
              // Always persist pendingPauseCleanup (with retry) when pause prevented removing the tab, even if a provisional write is still in flight.
              await persistPendingCleanupWithRetry(
                tab.id,
                {
                  sid,
                  origin: "created",
                  windowId: tab.windowId
                },
                myReleaseGen,
                mySessionCloseGen
              );
            } else {
              await Promise.race([
                ownership.release(tab.id).catch(() => {}),
                new Promise((r) => setTimeout(r, 300))
              ]);
              if (meta?.undo) {
                await meta.undo({ tabRemoved: removeTab }).catch(() => {});
              }
            }
          }
        };

        try {
          assertContextActive(ctx);
          assertSessionNotClosed(sid, mySessionCloseGen);
          meta = await ensureTabInSessionGroup(tab, sid, params.sessionTitle, ctx, "created", mySessionCloseGen);
          assertContextActive(ctx);
          assertSessionNotClosed(sid, mySessionCloseGen);
          const regEntry = await runCtxStorage(
            ownership.registerTab(tab.id, {
              sid,
              origin: "created",
              windowId: tab.windowId,
              shouldCommit: () =>
                (sessionCloseGen.get(sid) || 0) === mySessionCloseGen &&
                (tabReleaseGen.get(tab.id) || 0) === myReleaseGen
            }),
            ctx,
            "register_tab"
          );
          if (!regEntry) {
            throw new BridgeError(ERROR_CODES.CANCELLED, "Tab or session was closed during registration.");
          }
          assertContextActive(ctx);
        } catch (err) {
          await cleanupCreatedTab({ removeTab: true });
          throw err;
        } finally {
          const rem = (activeSessionRegistrations.get(sid) || 1) - 1;
          if (rem <= 0) activeSessionRegistrations.delete(sid);
          else activeSessionRegistrations.set(sid, rem);
        }

        if (hasUrl) {
          const loadRes = await waitForTabComplete(tab.id, 8000, ctx);
          if (loadRes.cancelled) {
            await cleanupCreatedTab({ removeTab: true });
            throw new BridgeError(ERROR_CODES.CANCELLED, "Open tab cancelled.");
          }
          if (loadRes.gone) {
            await cleanupCreatedTab({ removeTab: false });
            throw new BridgeError(ERROR_CODES.TAB_GONE, "Tab closed before finishing navigation.");
          }
          if (loadRes.deadlineExceeded) {
            await cleanupCreatedTab({ removeTab: true });
            throw new BridgeError(ERROR_CODES.TIMEOUT, "Open tab deadline exceeded.");
          }
          if (!loadRes.tab) {
            await cleanupCreatedTab({ removeTab: true });
            throw new BridgeError(ERROR_CODES.LOAD_TIMEOUT, "Open tab timed out waiting for page status.");
          }
          try {
            assertTabAllowed(loadRes.tab, { allowBlank: false });
            await notifyIndicator(tab.id, true, meta.color);
            assertContextActive(ctx);
          } catch (err) {
            await cleanupCreatedTab({ removeTab: true });
            throw err;
          }
          return {
            tabId: loadRes.tab.id,
            url: redactUrl(loadRes.tab.url || url),
            title: loadRes.tab.title || "",
            sessionId: sid,
            groupTitle: meta.title,
            groupColor: meta.color,
            active: loadRes.tab.active,
            timedOut: loadRes.timedOut
          };
        }

        return {
          tabId: tab.id,
          url: redactUrl(tab.url || url),
          title: tab.title || "",
          sessionId: sid,
          groupTitle: meta.title,
          groupColor: meta.color,
          active: tab.active
        };
      });
    }

    case "attach_tab": {
      const sid = validateSessionId(params.sessionId);
      const mySessionCloseGen = sessionCloseGen.get(sid) || 0;
      let candidateId = null;
      if (typeof params.tabId === "number") {
        candidateId = params.tabId;
      } else {
        const allTabs = (await chrome.tabs.query({})).filter((t) => !t.incognito);
        let match = null;
        if (params.urlContains || params.titleContains) {
          const uq = (params.urlContains || "").toLowerCase();
          const tq = (params.titleContains || "").toLowerCase();
          match = allTabs.find(
            (t) =>
              (!uq || (t.url || "").toLowerCase().includes(uq)) &&
              (!tq || (t.title || "").toLowerCase().includes(tq))
          );
        } else {
          const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          match = activeTab && !activeTab.incognito ? activeTab : allTabs[0];
        }
        candidateId = match?.id ?? null;
      }
      if (candidateId == null) {
        throw new BridgeError(ERROR_CODES.NO_SESSION_TAB, "No matching non-incognito tab found to attach.");
      }

      return locks.withLock(`tab:${candidateId}`, async () => {
        assertContextActive(ctx);
        await assertNotPaused(ctx);
        assertContextActive(ctx);
        const navGenAtAttach = tabNavGen.get(candidateId) || 0;
        let tab;
        try {
          const tabGet = chrome.tabs.get(candidateId);
          tabGet.catch(() => {});
          if (ctx) {
            const budgetLeft = ctx.deadline ? Math.max(1, ctx.deadline - Date.now()) : 15000;
            tab = await raceWithBudgetAndCancel(tabGet, ctx, budgetLeft, "__attach_tab_get_timeout__");
          } else {
            tab = await tabGet;
          }
        } catch (err) {
          if (err?.message === "__attach_tab_get_timeout__") {
            throw new BridgeError(ERROR_CODES.TIMEOUT, `Timed out checking tab ${candidateId}.`);
          }
          if (err instanceof BridgeError) throw err;
          throw new BridgeError(ERROR_CODES.TAB_GONE, `Tab ${candidateId} does not exist.`);
        }
        if (ownership.isOwnedByOther(tab.id, sid)) {
          throw new BridgeError(
            ERROR_CODES.TAB_NOT_OWNED,
            `Tab ${tab.id} is already owned by another active session.`
          );
        }
        assertTabAllowed(tab, { allowBlank: false });
        if (params.urlContains && !(tab.url || "").toLowerCase().includes(String(params.urlContains).toLowerCase())) {
          throw new BridgeError(
            ERROR_CODES.NO_SESSION_TAB,
            `Tab ${tab.id} navigated before attach and no longer matches urlContains.`
          );
        }
        if (
          params.titleContains &&
          !(tab.title || "").toLowerCase().includes(String(params.titleContains).toLowerCase())
        ) {
          throw new BridgeError(
            ERROR_CODES.NO_SESSION_TAB,
            `Tab ${tab.id} changed before attach and no longer matches titleContains.`
          );
        }
        assertContextActive(ctx);
        if (ctx) {
          ctx.boundTabId = tab.id;
          ctx.boundSid = sid;
          ctx.boundAllowBlank = false;
          ctx.boundNavGen = navGenAtAttach;
        }

        const myReleaseGen = tabReleaseGen.get(tab.id) || 0;
        const existing = ownership.getTab(tab.id);
        let meta = null;
        activeSessionRegistrations.set(sid, (activeSessionRegistrations.get(sid) || 0) + 1);
        try {
          assertSessionNotClosed(sid, mySessionCloseGen);
          meta = await ensureTabInSessionGroup(tab, sid, params.sessionTitle, ctx, "attached", mySessionCloseGen);
          assertContextActive(ctx);
          assertSessionNotClosed(sid, mySessionCloseGen);
          assertBoundNavGen(tab.id, ctx);
          if (!existing) {
            tabRefGen.set(tab.id, (tabRefGen.get(tab.id) || 0) + 1);
            await runCtxStorage(saveRefGensStrict(), ctx, "save_ref_gens_attach", 2000);
            assertContextActive(ctx);
            assertSessionNotClosed(sid, mySessionCloseGen);
            assertBoundNavGen(tab.id, ctx);
            const regEntry = await runCtxStorage(
              ownership.registerTab(tab.id, {
                sid,
                origin: "attached",
                windowId: tab.windowId,
                shouldCommit: () =>
                  (sessionCloseGen.get(sid) || 0) === mySessionCloseGen &&
                  (tabReleaseGen.get(tab.id) || 0) === myReleaseGen
              }),
              ctx,
              "register_attached_tab"
            );
            if (!regEntry) {
              throw new BridgeError(ERROR_CODES.CANCELLED, "Tab or session was closed during attach.");
            }
            assertContextActive(ctx);
            await ensureDebugger(tab.id, ctx);
            assertContextActive(ctx);
            await notifyIndicator(tab.id, true, meta.color);
            assertContextActive(ctx);
            assertBoundNavGen(tab.id, ctx);
          } else {
            await ensureDebugger(tab.id, ctx);
            assertContextActive(ctx);
            assertSessionNotClosed(sid, mySessionCloseGen);
            assertBoundNavGen(tab.id, ctx);
            await notifyIndicator(tab.id, true, meta.color);
            assertContextActive(ctx);
            assertSessionNotClosed(sid, mySessionCloseGen);
            assertBoundNavGen(tab.id, ctx);
            await runCtxStorage(
              ownership.touchTab(tab.id, tab.windowId, {
                shouldCommit: () =>
                  isContextActive(ctx) &&
                  (sessionCloseGen.get(sid) || 0) === mySessionCloseGen &&
                  (ctx?.boundNavGen == null || (tabNavGen.get(tab.id) || 0) === ctx.boundNavGen)
              }),
              ctx,
              "touch_attached_tab"
            );
            assertContextActive(ctx);
            assertSessionNotClosed(sid, mySessionCloseGen);
            assertBoundNavGen(tab.id, ctx);
          }
        } catch (err) {
          if (!existing) {
            if (attachedTabs.has(tab.id)) {
              await detachTracked(tab.id, 300);
            }
            bumpNavGen(tab.id);
            tabLogs.delete(tab.id);
            invalidateTabRefs(tab.id);
            if (pausedFlag && (meta || err?.groupedDuringPause)) {
              // Always persist pendingPauseCleanup (with retry) when pause prevented ungrouping, even if a provisional registration is still in flight.
              const curOwner = ownership.getTab(tab.id);
              if (!curOwner || curOwner.sid === sid) {
                await persistPendingCleanupWithRetry(
                  tab.id,
                  {
                    sid,
                    origin: "attached",
                    windowId: tab.windowId
                  },
                  myReleaseGen,
                  mySessionCloseGen
                );
              }
            } else {
              await Promise.race([
                ownership.release(tab.id).catch(() => {}),
                new Promise((r) => setTimeout(r, 300))
              ]);
              if (meta?.undo) {
                await meta.undo().catch(() => {});
              }
            }
            await notifyIndicator(tab.id, false);
          } else if (meta?.undo && !pausedFlag) {
            await meta.undo().catch(() => {});
          }
          throw err;
        } finally {
          const rem = (activeSessionRegistrations.get(sid) || 1) - 1;
          if (rem <= 0) activeSessionRegistrations.delete(sid);
          else activeSessionRegistrations.set(sid, rem);
        }
        return {
          tabId: tab.id,
          url: redactUrl(tab.url || ""),
          title: tab.title || "",
          sessionId: sid,
          groupTitle: meta.title,
          groupColor: meta.color,
          origin: ownership.getTab(tab.id)?.origin || "attached"
        };
      });
    }

    case "navigate": {
      return withOwnedTab(params, { allowBlank: true, bindDocument: false, ctx }, async (tab) => {
        assertContextActive(ctx);
        if (pausedFlag) {
          throw new BridgeError(ERROR_CODES.PAUSED, "CDPDeck is currently paused in the Chrome extension popup.");
        }
        const targetUrl = assertAllowedUrl(params.url, { allowBlank: false });
        await runCtxStorage(chrome.tabs.update(tab.id, { url: targetUrl }), ctx, "navigate_update");
        const loadRes = await waitForTabComplete(tab.id, 20000, ctx);
        if (loadRes.cancelled) {
          throw new BridgeError(ERROR_CODES.CANCELLED, "Navigation cancelled.");
        }
        if (loadRes.gone) {
          await boundedRelease(tab.id, ctx);
          throw new BridgeError(ERROR_CODES.TAB_GONE, `Tab ${tab.id} closed during navigation.`);
        }
        if (loadRes.timedOut) {
          throw new BridgeError(
            loadRes.deadlineExceeded ? ERROR_CODES.TIMEOUT : ERROR_CODES.LOAD_TIMEOUT,
            `Navigation to ${targetUrl} timed out.`
          );
        }
        assertTabAllowed(loadRes.tab, { allowBlank: false });
        const entry = ownership.getTab(tab.id);
        if (entry) {
          await notifyIndicator(tab.id, true, hashSessionColor(entry.sid));
        }
        return {
          tabId: loadRes.tab.id,
          url: redactUrl(loadRes.tab.url || targetUrl),
          title: loadRes.tab.title || ""
        };
      });
    }

    case "snapshot": {
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        const maxElements = Math.min(Math.max(Number(params.maxElements) || 60, 10), 200);
        const offset = Math.max(0, Number(params.offset) || 0);
        const textLimit =
          params.textLimit !== undefined
            ? Math.min(Math.max(Number(params.textLimit), 0), 8000)
            : 2000;
        const gen = (tabRefGen.get(tab.id) || 0) + 1;
        tabRefGen.set(tab.id, gen);
        await runCtxStorage(saveRefGensStrict(), ctx, "save_ref_gens", 2000);
        assertContextActive(ctx);

        const expr = `(() => {
          document.querySelectorAll('[data-agy-ref]').forEach((el) => el.removeAttribute('data-agy-ref'));
          function isHiddenInClosedDetails(el) {
            for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
              const p = n.parentElement;
              if (p && p.tagName === 'DETAILS' && !p.open) {
                let firstSummary = null;
                for (let c = p.firstElementChild; c; c = c.nextElementSibling) {
                  if (c.tagName === 'SUMMARY') {
                    firstSummary = c;
                    break;
                  }
                }
                if (n !== firstSummary) return true;
              }
            }
            return false;
          }
          const INTERACTIVE = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="radio"], [role="menuitem"], [contenteditable="true"], summary';
          const nodes = Array.from(document.querySelectorAll(INTERACTIVE));
          const visible = [];
          const hiddenFileInputs = new WeakSet();
          for (const el of nodes) {
            const isFileInput = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file';
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            const isHiddenEl = style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0;
            if (!isFileInput && (isHiddenInClosedDetails(el) || isHiddenEl)) continue;
            if (isFileInput && (isHiddenInClosedDetails(el) || isHiddenEl)) {
              hiddenFileInputs.add(el);
            }
            visible.push(el);
          }
          function isSensitive(el) {
            if (!el || el.nodeType !== 1) return false;
            const t = (el.getAttribute('type') || '').toLowerCase();
            if (t === 'password' || t === 'hidden') return true;
            const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
            if (/\\b(one-time-code|current-password|new-password)\\b/.test(ac) || /(^|\\s)cc-/.test(ac)) return true;
            return el.hasAttribute('data-sensitive');
          }
          function hasSensitiveAncestor(el) {
            for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
              if (isSensitive(n)) return true;
            }
            return false;
          }
          function safeVisibleText(root, maxLen) {
            if (!root || hasSensitiveAncestor(root) || isHiddenInClosedDetails(root)) return '';
            const parts = [];
            let len = 0;
            const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
            function walk(node) {
              if (len >= maxLen) return;
              if (node.nodeType === 3) {
                const t = node.nodeValue || '';
                if (t) {
                  parts.push(t);
                  len += t.length;
                }
                return;
              }
              if (node.nodeType !== 1) return;
              if (SKIP_TAGS.has(node.tagName) || isSensitive(node)) return;
              const st = window.getComputedStyle(node);
              if (st.display === 'none' || st.visibility === 'hidden') return;
              if (node.tagName === 'DETAILS' && !node.open) {
                for (let c = node.firstElementChild; c; c = c.nextElementSibling) {
                  if (c.tagName === 'SUMMARY') {
                    walk(c);
                    break;
                  }
                }
                return;
              }
              for (let c = node.firstChild; c; c = c.nextSibling) {
                walk(c);
                if (len >= maxLen) break;
              }
            }
            walk(root);
            return parts.join(' ').replace(/\\s+/g, ' ').trim().slice(0, maxLen);
          }
          const slice = visible.slice(${offset}, ${offset} + ${maxElements});
          const items = [];
          for (let i = 0; i < slice.length; i++) {
            const el = slice[i];
            const ref = 'g${gen}e' + (${offset} + i + 1);
            el.setAttribute('data-agy-ref', ref);
            const tag = el.tagName.toLowerCase();
            const role = el.getAttribute('role') || '';
            const type = el.getAttribute('type') || '';
            const selectedOpts = tag === 'select'
              ? (el.selectedOptions && el.selectedOptions.length
                  ? Array.from(el.selectedOptions)
                  : (el.options && el.selectedIndex >= 0 && el.options[el.selectedIndex] ? [el.options[el.selectedIndex]] : []))
              : [];
            const sensitive = hasSensitiveAncestor(el) || selectedOpts.some((opt) => hasSensitiveAncestor(opt));
            if (sensitive) {
              items.push({
                ref,
                tag,
                role: role || undefined,
                type: type || undefined,
                label: '',
                redacted: true
              });
              continue;
            }
            const isFileInput = tag === 'input' && type.toLowerCase() === 'file';
            const label = (
              el.getAttribute('aria-label') ||
              el.getAttribute('placeholder') ||
              el.getAttribute('title') ||
              (isFileInput ? (safeVisibleText(el.labels?.[0], 120) || el.getAttribute('name') || el.id || '') : safeVisibleText(el, 120)) ||
              el.value ||
              ''
            ).replace(/\\s+/g, ' ').trim().slice(0, 100);
            const href = tag === 'a'
              ? (typeof el.href === 'string' && el.href ? el.href : (el.getAttribute('href') || ''))
              : '';
            const item = {
              ref,
              tag,
              role: role || undefined,
              type: type || undefined,
              label
            };
            if (href) item.href = href;
            if (isFileInput) {
              if (hiddenFileInputs.has(el)) item.hidden = true;
              const acc = el.getAttribute('accept');
              if (acc) item.accept = acc;
              if (el.multiple) item.multiple = true;
            }
            if (tag === 'input' || tag === 'textarea' || tag === 'select') {
              item.value = String(el.value || '').slice(0, 80);
            }
            items.push(item);
          }
          const textLimit = ${textLimit};
          const textPreview = textLimit === 0
            ? ''
            : safeVisibleText(document.body, textLimit);
          return {
            url: location.href,
            title: document.title,
            generation: ${gen},
            offset: ${offset},
            totalElements: visible.length,
            elementCount: items.length,
            hasMore: ${offset} + items.length < visible.length,
            elements: items,
            textPreview
          };
        })()`;

        const res = await cdp(tab.id, "Runtime.evaluate", { expression: expr, returnByValue: true }, ctx);
        if (res.exceptionDetails) {
          throw new BridgeError(
            ERROR_CODES.INTERNAL,
            res.exceptionDetails.text || "Snapshot evaluation failed"
          );
        }
        const snapVal = res.result?.value || {};
        const rawPageUrl = typeof snapVal.url === "string" ? snapVal.url : "";
        if (rawPageUrl) {
          snapVal.url = redactUrl(rawPageUrl);
        }
        if (Array.isArray(snapVal.elements)) {
          for (const el of snapVal.elements) {
            if (el && typeof el.href === "string") {
              let resolvedHref = el.href;
              if (rawPageUrl) {
                try {
                  resolvedHref = new URL(el.href, rawPageUrl).href;
                } catch {
                  // keep raw href for redactUrl fallback
                }
              }
              el.href = redactUrl(resolvedHref).slice(0, 200);
            }
          }
        }
        return { tabId: tab.id, ...snapVal };
      });
    }

    case "click": {
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        const target = resolveRefOrSelector(tab.id, params);

        return withFocusEmulation(tab.id, ctx, async () => {
          await ensureSurfacePrimed(tab.id, ctx);

          const expr = `(() => {
            const el = document.querySelector(${JSON.stringify(target.selector)});
            if (!el) return { found: false };
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            const cx = Math.round(r.left + r.width / 2);
            const cy = Math.round(r.top + r.height / 2);
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== el && !el.contains(hit))) {
              return {
                found: true,
                occluded: true,
                hitTag: hit ? hit.tagName.toLowerCase() : 'none',
                hitText: (hit && (hit.innerText || hit.getAttribute?.('aria-label') || hit.id) || '').trim().slice(0, 60)
              };
            }
            return {
              found: true,
              occluded: false,
              x: cx,
              y: cy,
              tag: el.tagName.toLowerCase(),
              text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 80)
            };
          })()`;

          const locRes = await cdp(tab.id, "Runtime.evaluate", { expression: expr, returnByValue: true }, ctx);
          const info = locRes.result?.value;
          if (!info || !info.found) {
            throw new BridgeError(
              target.isRef ? ERROR_CODES.STALE_REF : ERROR_CODES.ELEMENT_NOT_FOUND,
              `Element not found for ${target.ref || target.selector}`
            );
          }
          if (info.occluded) {
            throw new BridgeError(
              ERROR_CODES.OCCLUDED,
              `Element is occluded at click point by <${info.hitTag}> (${info.hitText}).`
            );
          }

          await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y }, ctx);
          let mouseDownDispatched = false;
          try {
            await cdp(
              tab.id,
              "Input.dispatchMouseEvent",
              { type: "mousePressed", x: info.x, y: info.y, button: "left", clickCount: 1 },
              ctx,
              { onDispatched: () => { mouseDownDispatched = true; } }
            );
            await cdp(
              tab.id,
              "Input.dispatchMouseEvent",
              { type: "mouseReleased", x: info.x, y: info.y, button: "left", clickCount: 1 },
              ctx
            );
            mouseDownDispatched = false;
          } catch (err) {
            const isCancelledOrPausedOrTimedOut =
              pausedFlag ||
              !isContextActive(ctx) ||
              (err instanceof BridgeError &&
                (err.code === ERROR_CODES.CANCELLED ||
                  err.code === ERROR_CODES.PAUSED ||
                  err.code === ERROR_CODES.TIMEOUT));
            if (
              !isCancelledOrPausedOrTimedOut &&
              mouseDownDispatched &&
              (!ctx?.boundTabId || (tabNavGen.get(tab.id) || 0) === ctx.boundNavGen)
            ) {
              const rel = chrome.debugger
                .sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", {
                  type: "mouseReleased",
                  x: info.x,
                  y: info.y,
                  button: "left",
                  clickCount: 1
                })
                .catch(() => {});
              await Promise.race([rel, new Promise((r) => setTimeout(r, 250))]);
            }
            throw err;
          }
          return { ok: true, tabId: tab.id, clicked: info };
        });
      });
    }

    case "hover": {
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        const target = resolveRefOrSelector(tab.id, params);

        return withFocusEmulation(tab.id, ctx, async () => {
          await ensureSurfacePrimed(tab.id, ctx);

          const expr = `(() => {
            const el = document.querySelector(${JSON.stringify(target.selector)});
            if (!el) return { found: false };
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            const cx = Math.round(r.left + r.width / 2);
            const cy = Math.round(r.top + r.height / 2);
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== el && !el.contains(hit))) {
              return {
                found: true,
                occluded: true,
                hitTag: hit ? hit.tagName.toLowerCase() : 'none',
                hitText: (hit && (hit.innerText || hit.getAttribute?.('aria-label') || hit.id) || '').trim().slice(0, 60)
              };
            }
            return { found: true, occluded: false, x: cx, y: cy };
          })()`;

          const loc = (await cdp(tab.id, "Runtime.evaluate", { expression: expr, returnByValue: true }, ctx))
            .result?.value;
          if (!loc || !loc.found) {
            throw new BridgeError(
              target.isRef ? ERROR_CODES.STALE_REF : ERROR_CODES.ELEMENT_NOT_FOUND,
              `Element not found for ${target.ref || target.selector}`
            );
          }
          if (loc.occluded) {
            throw new BridgeError(
              ERROR_CODES.OCCLUDED,
              `Element is occluded at hover point by <${loc.hitTag}> (${loc.hitText}).`
            );
          }
          await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: loc.x, y: loc.y }, ctx);
          return { ok: true, tabId: tab.id, hovered: { x: loc.x, y: loc.y } };
        });
      });
    }

    case "type": {
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        if (params.expectOrigin !== undefined) {
          let expectedOrigin;
          try {
            const parsedExp = new URL(String(params.expectOrigin));
            if (
              (parsedExp.protocol !== "http:" && parsedExp.protocol !== "https:") ||
              String(params.expectOrigin) !== parsedExp.origin
            ) {
              throw new Error("invalid origin");
            }
            expectedOrigin = parsedExp.origin;
          } catch {
            throw new BridgeError(
              ERROR_CODES.INVALID_PARAMS,
              "expectOrigin must be an exact http(s) origin (e.g. 'https://example.com')."
            );
          }
          let actualOrigin = "";
          try {
            actualOrigin = new URL(String(tab.url || "")).origin;
          } catch {
            actualOrigin = "";
          }
          if (!actualOrigin || actualOrigin === "null" || actualOrigin !== expectedOrigin) {
            throw new BridgeError(
              ERROR_CODES.ORIGIN_MISMATCH,
              `Tab origin "${actualOrigin || "(unknown)"}" does not match expected origin "${expectedOrigin}".`
            );
          }
        }
        const target = resolveRefOrSelector(tab.id, params);

        return withFocusEmulation(tab.id, ctx, async () => {
          const focusExpr = `(() => {
            const el = document.querySelector(${JSON.stringify(target.selector)});
            if (!el) return { found: false };
            if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') {
              return { found: true, focusable: false, reason: 'Element is disabled' };
            }
            if ('readOnly' in el && el.readOnly) {
              return { found: true, focusable: false, reason: 'Element is read-only' };
            }
            const checkFocused = () => {
              const active = document.activeElement;
              return Boolean(
                active === el ||
                (active && el.contains(active)) ||
                (el.shadowRoot && el.shadowRoot.activeElement)
              );
            };
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            el.focus();
            if (!checkFocused()) {
              return { found: true, focusable: false, reason: 'Element could not receive focus' };
            }
            ${
              params.clear
                ? `if ('value' in el) {
              const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, '');
              else el.value = '';
              el.dispatchEvent(new Event('input', { bubbles: true }));
            } else if (el.isContentEditable) {
              el.textContent = '';
              el.dispatchEvent(new Event('input', { bubbles: true }));
            }
            if (!checkFocused()) {
              return { found: true, focusable: false, reason: 'Element lost focus after clear' };
            }`
                : ""
            }
            const textToType = ${JSON.stringify(params.text != null ? String(params.text) : "")};
            if (textToType) {
              if ('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
                const cur = String(el.value ?? '');
                const start = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
                const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
                const nextVal = cur.slice(0, start) + textToType + cur.slice(end);
                const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                if (setter) setter.call(el, nextVal);
                else el.value = nextVal;
                if (typeof el.setSelectionRange === 'function') {
                  try { el.setSelectionRange(start + textToType.length, start + textToType.length); } catch {}
                }
                const inputEv = typeof InputEvent === 'function'
                  ? new InputEvent('input', { bubbles: true, data: textToType, inputType: 'insertText' })
                  : new Event('input', { bubbles: true });
                el.dispatchEvent(inputEv);
                el.dispatchEvent(new Event('change', { bubbles: true }));
              } else if (el.isContentEditable) {
                const inserted = typeof document.execCommand === 'function'
                  ? document.execCommand('insertText', false, textToType)
                  : false;
                if (!inserted) {
                  el.textContent = String(el.textContent || '') + textToType;
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                }
              } else {
                return { found: true, focusable: false, reason: 'Element is not a text input or contenteditable' };
              }
            }
            if (${Boolean(params.pressEnter)}) {
              if (!checkFocused()) {
                return { found: true, focusable: false, reason: 'Element lost focus before pressEnter' };
              }
              const kd = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
              const notCancelled = el.dispatchEvent(kd);
              if (notCancelled) {
                const kp = new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
                const kpNotCancelled = el.dispatchEvent(kp);
                if (kpNotCancelled) {
                  if (el.tagName === 'INPUT' && el.form) {
                    const isControlDisabled = (c) => {
                      if (typeof c.matches === 'function') {
                        try { if (c.matches(':disabled')) return true; } catch {}
                      }
                      if (c.disabled) return true;
                      let fs = c.closest?.('fieldset[disabled]');
                      while (fs) {
                        const firstLegend = fs.querySelector(':scope > legend');
                        if (!firstLegend || !firstLegend.contains(c)) return true;
                        fs = fs.parentElement?.closest?.('fieldset[disabled]');
                      }
                      return false;
                    };
                    const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
                    const allCandidates = Array.from(
                      (rootNode && typeof rootNode.querySelectorAll === 'function' ? rootNode : document).querySelectorAll('button, input')
                    ).filter((c) => c.form === el.form);
                    const defaultSubmit = allCandidates.find(
                      (c) =>
                        (c.tagName === 'BUTTON' && (!c.type || c.type.toLowerCase() === 'submit')) ||
                        (c.tagName === 'INPUT' && (c.type.toLowerCase() === 'submit' || c.type.toLowerCase() === 'image'))
                    );
                    if (defaultSubmit) {
                      if (!isControlDisabled(defaultSubmit)) {
                        try { defaultSubmit.click(); } catch {}
                      }
                    } else {
                      const implicitTypes = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'date', 'month', 'week', 'time', 'datetime-local', 'number']);
                      const textInputs = allCandidates.filter((c) => c.tagName === 'INPUT' && implicitTypes.has((c.type || 'text').toLowerCase()));
                      if (textInputs.length <= 1) {
                        try {
                          if (typeof HTMLFormElement !== 'undefined' && typeof HTMLFormElement.prototype.requestSubmit === 'function') {
                            HTMLFormElement.prototype.requestSubmit.call(el.form);
                          } else if (typeof el.form.requestSubmit === 'function') {
                            el.form.requestSubmit();
                          }
                        } catch {}
                      }
                    }
                  } else if (el.tagName === 'TEXTAREA') {
                    const cur = String(el.value ?? '');
                    const start = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
                    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
                    const nextVal = cur.slice(0, start) + '\\n' + cur.slice(end);
                    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
                    if (setter) setter.call(el, nextVal);
                    else el.value = nextVal;
                    if (typeof el.setSelectionRange === 'function') {
                      try { el.setSelectionRange(start + 1, start + 1); } catch {}
                    }
                    const inputEv = typeof InputEvent === 'function'
                      ? new InputEvent('input', { bubbles: true, data: null, inputType: 'insertLineBreak' })
                      : new Event('input', { bubbles: true });
                    el.dispatchEvent(inputEv);
                  }
                }
              }
              el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            }
            return { found: true, focusable: true, tag: el.tagName.toLowerCase() };
          })()`;
          const focusRes = await cdp(
            tab.id,
            "Runtime.evaluate",
            { expression: focusExpr, returnByValue: true },
            ctx
          );
          if (!focusRes.result?.value?.found) {
            throw new BridgeError(
              target.isRef ? ERROR_CODES.STALE_REF : ERROR_CODES.ELEMENT_NOT_FOUND,
              `Element not found for ${target.ref || target.selector}`
            );
          }
          if (focusRes.result?.value?.focusable === false) {
            throw new BridgeError(
              ERROR_CODES.INVALID_PARAMS,
              `Cannot type into ${target.ref || target.selector}: ${focusRes.result.value.reason || "not focusable"}`
            );
          }
          if (params.redactResult) {
            return { ok: true, tabId: tab.id, redacted: true };
          }
          return { ok: true, tabId: tab.id, typedLength: String(params.text || "").length };
        });
      });
    }

    case "press_key": {
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        const key = String(params.key || "");
        if (!key) {
          throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "key is required.");
        }
        const KEY_CODES = {
          Enter: { code: "Enter", vk: 13 },
          Escape: { code: "Escape", vk: 27 },
          Tab: { code: "Tab", vk: 9 },
          Backspace: { code: "Backspace", vk: 8 },
          Delete: { code: "Delete", vk: 46 },
          Space: { code: "Space", vk: 32, key: " " },
          ArrowUp: { code: "ArrowUp", vk: 38 },
          ArrowDown: { code: "ArrowDown", vk: 40 },
          ArrowLeft: { code: "ArrowLeft", vk: 37 },
          ArrowRight: { code: "ArrowRight", vk: 39 },
          Home: { code: "Home", vk: 36 },
          End: { code: "End", vk: 35 },
          PageUp: { code: "PageUp", vk: 33 },
          PageDown: { code: "PageDown", vk: 34 }
        };
        const mods = Array.isArray(params.modifiers) ? params.modifiers : [];
        let modifierMask = 0;
        for (const m of mods) {
          const low = String(m).toLowerCase();
          if (low === "alt" || low === "option") modifierMask |= 1;
          else if (low === "ctrl" || low === "control") modifierMask |= 2;
          else if (low === "meta" || low === "cmd" || low === "command") modifierMask |= 4;
          else if (low === "shift") modifierMask |= 8;
        }
        const mapped = Object.hasOwn(KEY_CODES, key) ? KEY_CODES[key] : null;
        const keyVal = mapped?.key ?? key;
        const codeVal = mapped?.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key);
        const vk = mapped?.vk ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);

        return withFocusEmulation(tab.id, ctx, async () => {
          let keyDownDispatched = false;
          try {
            await cdp(
              tab.id,
              "Input.dispatchKeyEvent",
              { type: "keyDown", key: keyVal, code: codeVal, windowsVirtualKeyCode: vk, modifiers: modifierMask },
              ctx,
              { onDispatched: () => { keyDownDispatched = true; } }
            );
            await cdp(
              tab.id,
              "Input.dispatchKeyEvent",
              { type: "keyUp", key: keyVal, code: codeVal, windowsVirtualKeyCode: vk, modifiers: modifierMask },
              ctx
            );
            keyDownDispatched = false;
          } catch (err) {
            const isCancelledOrPausedOrTimedOut =
              pausedFlag ||
              !isContextActive(ctx) ||
              (err instanceof BridgeError &&
                (err.code === ERROR_CODES.CANCELLED ||
                  err.code === ERROR_CODES.PAUSED ||
                  err.code === ERROR_CODES.TIMEOUT));
            if (
              !isCancelledOrPausedOrTimedOut &&
              keyDownDispatched &&
              (!ctx?.boundTabId || (tabNavGen.get(tab.id) || 0) === ctx.boundNavGen)
            ) {
              const rel = chrome.debugger
                .sendCommand({ tabId: tab.id }, "Input.dispatchKeyEvent", {
                  type: "keyUp",
                  key: keyVal,
                  code: codeVal,
                  windowsVirtualKeyCode: vk,
                  modifiers: modifierMask
                })
                .catch(() => {});
              await Promise.race([rel, new Promise((r) => setTimeout(r, 250))]);
            }
            throw err;
          }
          return { ok: true, tabId: tab.id, key, modifiers: mods };
        });
      });
    }

    case "select_option": {
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        const target = resolveRefOrSelector(tab.id, params);

        const expr = `(() => {
          const el = document.querySelector(${JSON.stringify(target.selector)});
          if (!el) return { ok: false, missing: true, error: 'Select element not found' };
          if (el.tagName.toLowerCase() !== 'select') return { ok: false, error: 'Target element is not a <select>' };
          const opts = Array.from(el.options);
          const idx = opts.findIndex(o =>
            (${params.value !== undefined ? `o.value === ${JSON.stringify(String(params.value))}` : "false"}) ||
            (${params.label !== undefined ? `o.text.trim() === ${JSON.stringify(String(params.label).trim())}` : "false"})
          );
          if (idx === -1) return { ok: false, invalidOption: true, error: 'Option not found', available: opts.map(o => ({ value: o.value, label: o.text.trim() })) };
          const target = opts[idx];
          if (target.disabled || (target.parentElement?.tagName === 'OPTGROUP' && target.parentElement.disabled)) {
            return { ok: false, error: 'Option is disabled' };
          }
          el.selectedIndex = idx;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          const actualIdx = el.selectedIndex;
          const actual = actualIdx >= 0 ? el.options[actualIdx] : null;
          if (!actual) {
            return { ok: false, error: 'Selection was cleared by page handler (selectedIndex = -1)' };
          }
          return { ok: true, selected: { value: actual.value, label: actual.text.trim(), index: actualIdx } };
        })()`;
        const res = (await cdp(tab.id, "Runtime.evaluate", { expression: expr, returnByValue: true }, ctx))
          .result?.value;
        if (!res?.ok) {
          if (res?.missing) {
            throw new BridgeError(
              target.isRef ? ERROR_CODES.STALE_REF : ERROR_CODES.ELEMENT_NOT_FOUND,
              res.error
            );
          }
          throw new BridgeError(ERROR_CODES.INVALID_PARAMS, res?.error || "Failed to select option");
        }
        return { tabId: tab.id, ...res };
      });
    }

    case "scroll": {
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        const amount = Number(params.amount) || 600;
        const dir = params.direction || "down";
        const dx = dir === "right" ? amount : dir === "left" ? -amount : 0;
        const dy = dir === "down" ? amount : dir === "up" ? -amount : 0;
        const res = await cdp(
          tab.id,
          "Runtime.evaluate",
          {
            expression: `(() => { window.scrollBy(${dx}, ${dy}); return { scrollX: window.scrollX, scrollY: window.scrollY }; })()`,
            returnByValue: true
          },
          ctx
        );
        return { ok: true, tabId: tab.id, ...res.result?.value };
      });
    }

    case "upload_file": {
      if (!settings.fileUploadEnabled) {
        throw new BridgeError(
          ERROR_CODES.FILE_UPLOAD_DISABLED,
          "Local file upload is disabled in the CDPDeck extension popup."
        );
      }
      const files = params.files;
      if (!Array.isArray(files) || files.length < 1 || files.length > 20) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "upload_file requires files as an array of 1 to 20 paths.");
      }
      for (const raw of files) {
        if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > 4096) {
          throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Each file path must be a non-empty string (<= 4096 chars).");
        }
        if (/[\x00-\x1f]/.test(raw) || /^\\\\/.test(raw) || /^\/\//.test(raw)) {
          throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Invalid or unsupported file path.");
        }
        const isWinAbs = /^[A-Za-z]:[\\/]/.test(raw);
        const isPosixAbs = raw.startsWith("/");
        if (!isWinAbs && !isPosixAbs) {
          throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `File path must be absolute: ${raw.slice(0, 120)}`);
        }
        const rest = isWinAbs ? raw.slice(3) : raw.slice(1);
        const segments = rest.split(/[\\/]+/).filter(Boolean);
        if (segments.length === 0 || segments.some((seg) => seg === "..")) {
          throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Invalid file path or traversal segment.");
        }
      }

      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        const target = resolveRefOrSelector(tab.id, params);
        const locateExpr = `(() => {
          const el = document.querySelector(${JSON.stringify(target.selector)});
          if (!el) return "__CDPDECK_ERR__:missing:File input element not found";
          if (el.tagName.toLowerCase() !== "input" || (el.getAttribute("type") || "").toLowerCase() !== "file") {
            return "__CDPDECK_ERR__:invalid:Target element is not an <input type=\\"file\\">";
          }
          if (el.disabled) return "__CDPDECK_ERR__:disabled:Target file input is disabled";
          if (${files.length} > 1 && !el.multiple) {
            return "__CDPDECK_ERR__:not_multiple:Target file input does not have the multiple attribute";
          }
          return el;
        })()`;

        let objectId = null;
        try {
          const evalRes = await cdp(
            tab.id,
            "Runtime.evaluate",
            { expression: locateExpr, returnByValue: false },
            ctx,
            { requireFileUpload: true }
          );
          if (evalRes.exceptionDetails) {
            const rawErr =
              evalRes.exceptionDetails.exception?.description ||
              evalRes.exceptionDetails.text ||
              "Failed to locate file input";
            throw new BridgeError(ERROR_CODES.INVALID_PARAMS, String(rawErr).slice(0, 500));
          }
          if (evalRes.result?.type === "string" && typeof evalRes.result.value === "string") {
            const val = evalRes.result.value;
            if (val.startsWith("__CDPDECK_ERR__:missing:")) {
              throw new BridgeError(
                target.isRef ? ERROR_CODES.STALE_REF : ERROR_CODES.ELEMENT_NOT_FOUND,
                val.slice("__CDPDECK_ERR__:missing:".length)
              );
            }
            if (val.startsWith("__CDPDECK_ERR__:")) {
              const parts = val.split(":");
              throw new BridgeError(ERROR_CODES.INVALID_PARAMS, parts.slice(3).join(":") || "Invalid file input");
            }
          }
          objectId = evalRes.result?.objectId || null;
          if (!objectId) {
            throw new BridgeError(ERROR_CODES.ELEMENT_NOT_FOUND, "Unable to resolve file input DOM node.");
          }

          await cdp(
            tab.id,
            "DOM.setFileInputFiles",
            { objectId, files },
            ctx,
            { requireFileUpload: true }
          );

          const verifyRes = await cdp(
            tab.id,
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration:
                "function() { return Array.from(this.files || []).map((f) => ({ name: f.name, size: f.size, type: f.type })); }",
              returnByValue: true
            },
            ctx,
            { requireFileUpload: true }
          );
          const uploaded = Array.isArray(verifyRes.result?.value) ? verifyRes.result.value : [];
          return { ok: true, tabId: tab.id, fileCount: uploaded.length, files: uploaded };
        } finally {
          if (objectId && attachedTabs.has(tab.id)) {
            await chrome.debugger
              .sendCommand({ tabId: tab.id }, "Runtime.releaseObject", { objectId })
              .catch(() => {});
          }
        }
      });
    }

    case "screenshot": {
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        const captureParams = { format: "png", fromSurface: true };
        let width = tab.width || 0;
        let height = tab.height || 0;
        let truncated = false;

        if (params.fullPage) {
          const metrics = await cdp(tab.id, "Page.getLayoutMetrics", {}, ctx);
          const contentSize = metrics.cssContentSize || metrics.contentSize;
          if (contentSize) {
            width = Math.round(contentSize.width);
            const rawH = Math.round(contentSize.height);
            height = Math.min(rawH, 8000);
            truncated = rawH > 8000;
            captureParams.clip = { x: 0, y: 0, width: contentSize.width, height, scale: 1 };
            captureParams.captureBeyondViewport = true;
          }
        } else {
          const metrics = await cdp(tab.id, "Page.getLayoutMetrics", {}, ctx);
          const vp = metrics.cssLayoutViewport || metrics.layoutViewport;
          if (vp) {
            width = Math.round(vp.clientWidth);
            height = Math.round(vp.clientHeight);
          }
        }

        let res;
        let captureStrategy = "direct";
        try {
          res = await withFocusEmulation(tab.id, ctx, async () => {
            const shotPromise = cdp(tab.id, "Page.captureScreenshot", captureParams, ctx);
            shotPromise.catch(() => {});
            try {
              captureStrategy = "direct";
              return await raceWithBudgetAndCancel(shotPromise, ctx, 1500);
            } catch (err1) {
              if (String(err1?.message) !== "__bg_shot_timeout__") throw err1;
              const nudgeNonce = Math.random().toString(36).slice(2, 10);
              let nudgeInjected = false;
              const boundNavGenAtInject = tabNavGen.get(tab.id) || 0;
              try {
                await cdp(
                  tab.id,
                  "Runtime.evaluate",
                  {
                    expression: `(() => { const d = document.createElement('div'); d.setAttribute('data-cdpdeck-nudge', ${JSON.stringify(nudgeNonce)}); d.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;pointer-events:none;background:transparent;will-change:transform;transform:translateZ(0);z-index:-2147483647'; (document.body||document.documentElement).appendChild(d); return true; })()`,
                    returnByValue: true
                  },
                  ctx
                );
                nudgeInjected = true;
                captureStrategy = "dom-nudge";
                return await raceWithBudgetAndCancel(shotPromise, ctx, 3500);
              } finally {
                if (
                  !pausedFlag &&
                  isContextActive(ctx) &&
                  nudgeInjected &&
                  attachedTabs.has(tab.id) &&
                  (tabNavGen.get(tab.id) || 0) === boundNavGenAtInject
                ) {
                  const cleanCmd = chrome.debugger
                    .sendCommand({ tabId: tab.id }, "Runtime.evaluate", {
                      expression: `(() => { document.querySelectorAll('[data-cdpdeck-nudge=${JSON.stringify(nudgeNonce)}]').forEach((n) => n.remove()); return true; })()`,
                      returnByValue: true
                    })
                    .catch(() => {});
                  await Promise.race([cleanCmd, new Promise((r) => setTimeout(r, 250))]);
                }
              }
            }
          });
        } catch (err) {
          if (String(err?.message) !== "__bg_shot_timeout__") throw err;
          if (params.allowActivate !== true) {
            throw new BridgeError(
              ERROR_CODES.SCREENSHOT_UNAVAILABLE,
              "Background screenshot timed out after 5000ms. Pass allowActivate=true to briefly activate the tab."
            );
          }
          let fallbackDone = false;
          let moveAttempts = 0;
          while (!fallbackDone) {
            assertContextActive(ctx);
            const refreshedTab = await runCtxStorage(chrome.tabs.get(tab.id), ctx, "screenshot_refresh_tab");
            const targetWindowId = refreshedTab.windowId;
            // Await any unsettled activation/restoration OUTSIDE the window lock to avoid deadlocking late restoration.
            while (windowPendingOps.has(targetWindowId)) {
              const pendingOp = windowPendingOps.get(targetWindowId);
              const waitBudget = ctx?.deadline ? Math.max(1, ctx.deadline - Date.now()) : 2000;
              await raceWithBudgetAndCancel(
                pendingOp,
                ctx,
                waitBudget,
                "__window_pending_op_timeout__"
              ).catch((err) => {
                if (err?.message === "__window_pending_op_timeout__") {
                  throw new BridgeError(
                    ERROR_CODES.SCREENSHOT_UNAVAILABLE,
                    "A previous screenshot tab activation/restoration is still pending in this window."
                  );
                }
                throw err;
              });
              assertContextActive(ctx);
            }
            let retryForPendingOp = false;
            await locks.withLock(`window-activate:${targetWindowId}`, async () => {
              assertContextActive(ctx);
              await assertNotPaused(ctx);
              if (windowPendingOps.has(targetWindowId)) {
                retryForPendingOp = true;
                return;
              }
              let userIntervened = false;
              let activationDispatched = false;
              let listenerExpired = false;
              const onActivated = (activeInfo) => {
                if (activeInfo.windowId === targetWindowId) {
                  if (!activationDispatched || activeInfo.tabId !== tab.id) {
                    userIntervened = true;
                  }
                }
              };
              let listenerRemoved = false;
              let lateCleanupTimer = null;
              const removeActivatedListener = (expired = false) => {
                if (expired) {
                  listenerExpired = true;
                }
                if (listenerRemoved) return;
                listenerRemoved = true;
                chrome.tabs.onActivated.removeListener(onActivated);
                if (lateCleanupTimer) {
                  clearTimeout(lateCleanupTimer);
                  lateCleanupTimer = null;
                }
              };
              // Register onActivated BEFORE querying active tab so no user tab switch in the gap goes unseen.
              chrome.tabs.onActivated.addListener(onActivated);
              let prevActiveId = null;
              let myActivateGen = null;
              let activateAborted = false;
              let activateSettled = false;
              let activateSucceeded = false;
              let activatedInTargetWindow = false;
              let keepListenerForLateActivate = false;
              let activateTrackPromise = null;
              const restorePrevActiveInWindow = async () => {
                if (pausedFlag || userIntervened || listenerExpired || !activatedInTargetWindow) return;
                if (prevActiveId == null || prevActiveId === tab.id) return;
                const [nowActive] = await Promise.race([
                  chrome.tabs.query({ windowId: targetWindowId, active: true }).catch(() => []),
                  new Promise((r) => setTimeout(() => r([]), 300))
                ]);
                if (pausedFlag || userIntervened || listenerExpired || nowActive?.id !== tab.id) return;
                const prevTabInfo = await Promise.race([
                  chrome.tabs.get(prevActiveId).catch(() => null),
                  new Promise((r) => setTimeout(() => r(null), 300))
                ]);
                if (!prevTabInfo || prevTabInfo.windowId !== targetWindowId) return;
                if (pausedFlag || userIntervened || listenerExpired) return;
                const restoreCall = chrome.tabs.update(prevActiveId, { active: true }).then(
                  (restoredTab) => restoredTab,
                  () => null
                );
                let restoreSettled = false;
                const trackedRestore = restoreCall.finally(() => {
                  restoreSettled = true;
                });
                await Promise.race([trackedRestore, new Promise((r) => setTimeout(r, 300))]);
                if (!restoreSettled) {
                  windowPendingOps.set(targetWindowId, trackedRestore);
                  trackedRestore.finally(() => {
                    if (windowPendingOps.get(targetWindowId) === trackedRestore) {
                      windowPendingOps.delete(targetWindowId);
                    }
                  });
                }
              };
              try {
                const [queriedActive] = await runCtxStorage(
                  chrome.tabs.query({ windowId: targetWindowId, active: true }),
                  ctx,
                  "screenshot_query_active"
                );
                const lockedTab = await runCtxStorage(chrome.tabs.get(tab.id), ctx, "screenshot_verify_window");
                assertTabAllowed(lockedTab, { allowBlank: false });
                if (ctx?.boundNavGen != null && (tabNavGen.get(tab.id) || 0) !== ctx.boundNavGen) {
                  throw new BridgeError(
                    ERROR_CODES.STALE_REF,
                    "Tab navigated before screenshot activation fallback; retry against updated page."
                  );
                }
                if (lockedTab.windowId !== targetWindowId) {
                  if (moveAttempts >= 1) {
                    throw new BridgeError(
                      ERROR_CODES.SCREENSHOT_UNAVAILABLE,
                      "Tab moved between windows during screenshot activation."
                    );
                  }
                  moveAttempts += 1;
                  return;
                }
                if (userIntervened) {
                  throw new BridgeError(
                    ERROR_CODES.SCREENSHOT_UNAVAILABLE,
                    "User switched tabs in this window before screenshot activation."
                  );
                }
                myActivateGen = (windowActivateGen.get(targetWindowId) || 0) + 1;
                windowActivateGen.set(targetWindowId, myActivateGen);
                prevActiveId = queriedActive?.id ?? null;
                assertContextActive(ctx);
                assertNotPausedSync();
                activationDispatched = true;
                const activateCall = chrome.tabs.update(tab.id, { active: true });
                activateTrackPromise = activateCall.then(
                  async (updatedTab) => {
                    activateSettled = true;
                    activateSucceeded = true;
                    activatedInTargetWindow = !updatedTab || updatedTab.windowId === targetWindowId;
                    try {
                      if (
                        activateAborted &&
                        activatedInTargetWindow &&
                        !pausedFlag &&
                        !listenerExpired &&
                        !userIntervened &&
                        prevActiveId != null &&
                        prevActiveId !== tab.id &&
                        windowActivateGen.get(targetWindowId) === myActivateGen
                      ) {
                        await locks.withLock(`window-activate:${targetWindowId}`, async () => {
                          if (
                            pausedFlag ||
                            listenerExpired ||
                            userIntervened ||
                            windowActivateGen.get(targetWindowId) !== myActivateGen
                          ) {
                            return;
                          }
                          await restorePrevActiveInWindow();
                        });
                      }
                    } finally {
                      if (keepListenerForLateActivate) {
                        removeActivatedListener();
                      }
                    }
                  },
                  () => {
                    activateSettled = true;
                    if (keepListenerForLateActivate) {
                      removeActivatedListener();
                    }
                  }
                );
                await runCtxStorage(activateCall, ctx, "screenshot_activate");
                await sleepWithCancel(150, ctx);
                assertContextActive(ctx);
                captureStrategy = "activate-fallback";
                const fbShot = cdp(tab.id, "Page.captureScreenshot", captureParams, ctx);
                fbShot.catch(() => {});
                res = await raceWithBudgetAndCancel(fbShot, ctx, 5000);
                fallbackDone = true;
              } catch (fbErr) {
                activateAborted = true;
                if (String(fbErr?.message) === "__bg_shot_timeout__") {
                  throw new BridgeError(
                    ERROR_CODES.SCREENSHOT_UNAVAILABLE,
                    "Screenshot timed out even after activating tab."
                  );
                }
                throw fbErr;
              } finally {
                if (
                  !pausedFlag &&
                  !userIntervened &&
                  activatedInTargetWindow &&
                  prevActiveId != null &&
                  prevActiveId !== tab.id &&
                  (activateSucceeded || !activateAborted)
                ) {
                  await restorePrevActiveInWindow();
                }
                if (activateAborted && !activateSettled && activateTrackPromise) {
                  keepListenerForLateActivate = true;
                  windowPendingOps.set(targetWindowId, activateTrackPromise);
                  activateTrackPromise.finally(() => {
                    if (windowPendingOps.get(targetWindowId) === activateTrackPromise) {
                      windowPendingOps.delete(targetWindowId);
                    }
                  });
                  lateCleanupTimer = setTimeout(() => removeActivatedListener(true), 10000);
                } else {
                  removeActivatedListener();
                }
              }
            });
            if (retryForPendingOp) continue;
          }
        }
        if (typeof res?.data === "string" && res.data.length > 14 * 1024 * 1024) {
          throw new BridgeError(
            ERROR_CODES.INTERNAL,
            "Screenshot payload exceeds 14 MiB bridge limit; retry with fullPage=false or a smaller viewport."
          );
        }
        return { tabId: tab.id, mimeType: "image/png", data: res.data, width, height, truncated, captureStrategy };
      });
    }

    case "evaluate": {
      if (!settings.evaluateEnabled) {
        throw new BridgeError(
          ERROR_CODES.EVALUATE_DISABLED,
          "JavaScript evaluation is disabled in the CDPDeck extension popup."
        );
      }
      const expression = String(params.expression || "");
      if (!expression.trim() || expression.length > 20000) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "expression must be 1..20000 characters.");
      }
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        const res = await cdp(
          tab.id,
          "Runtime.evaluate",
          { expression, returnByValue: true, awaitPromise: true },
          ctx,
          { requireEvaluate: true }
        );
        if (res.exceptionDetails) {
          const rawErr =
            res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation error";
          throw new BridgeError(ERROR_CODES.INTERNAL, String(rawErr).slice(0, 4000));
        }
        return { tabId: tab.id, value: res.result?.value };
      });
    }

    case "close_tab": {
      const sid = validateSessionId(params.sessionId);
      const tabId = await resolveOwnedTabId(params, { ctx });
      return locks.withLock(`tab:${tabId}`, async () => {
        assertContextActive(ctx);
        await assertNotPaused(ctx);
        assertContextActive(ctx);
        const entry = ownership.assertOwned(tabId, sid);
        await stopTabRecording(tabId, { reason: "tab_closed", notifyLeader: true, stopCdp: true });
        if (entry.origin === "attached") {
          await releaseAttachedTab(tabId, ctx, { strict: true });
          void maybeAutoCloseSessionMonitor(sid);
          return { ok: true, tabId, released: true };
        }
        await ungroupTabBeforeRemove(tabId, ctx, "close_tab_ungroup");
        try {
          await runCtxStorage(chrome.tabs.remove(tabId), ctx, "close_tab_remove");
        } catch (err) {
          if (err instanceof BridgeError) throw err;
          if (!String(err?.message || err).includes("No tab with id")) {
            throw err;
          }
        }
        attachedTabs.delete(tabId);
        cancelPendingCleanupRetry(tabId);
        bumpNavGen(tabId);
        tabLogs.delete(tabId);
        tabRefGen.delete(tabId);
        void saveRefGens();
        await runCtxStorage(ownership.release(tabId), ctx, "close_tab_release");
        void maybeAutoCloseSessionMonitor(sid);
        return { ok: true, closedTabId: tabId, released: false };
      });
    }

    case "close_session": {
      assertContextActive(ctx);
      await assertNotPaused(ctx);
      assertContextActive(ctx);
      const sid = validateSessionId(params.sessionId);
      // Fence any late group callbacks or queued cleanup retries from before this close_session.
      sessionCloseGen.set(sid, (sessionCloseGen.get(sid) || 0) + 1);
      const tabIdSet = new Set();
      for (const e of ownership.getSessionTabs(sid)) tabIdSet.add(e.tabId);
      for (const e of getPendingCleanupTabsForSession(sid)) tabIdSet.add(e.tabId);
      const closedTabIds = [];
      const releasedTabIds = [];
      const failedTabIds = [];
      for (const tabId of tabIdSet) {
        assertContextActive(ctx);
        await locks.withLock(`tab:${tabId}`, async () => {
          assertContextActive(ctx);
          await assertNotPaused(ctx);
          assertContextActive(ctx);
          const cur = ownership.getTab(tabId);
          const queued = pendingCleanupRetries.get(tabId);
          // Never touch a tab currently owned by a different session, even if a stale retry record for sid exists.
          const effective = cur
            ? cur.sid === sid
              ? cur
              : null
            : queued?.spec?.sid === sid
              ? queued.spec
              : null;
          if (!effective) {
            if (cur && cur.sid !== sid && queued?.spec?.sid === sid) {
              clearTimeout(queued.timerId);
              pendingCleanupRetries.delete(tabId);
            }
            return;
          }
          await stopTabRecording(tabId, { reason: "tab_closed", notifyLeader: true, stopCdp: true });
          if (effective.origin === "attached") {
            try {
              await releaseAttachedTab(tabId, ctx, { strict: true });
              releasedTabIds.push(tabId);
            } catch (err) {
              if (
                err instanceof BridgeError &&
                (err.code === ERROR_CODES.CANCELLED || err.code === ERROR_CODES.TIMEOUT || err.code === ERROR_CODES.PAUSED)
              ) {
                throw err;
              }
              failedTabIds.push(tabId);
            }
            return;
          }
          await ungroupTabBeforeRemove(tabId, ctx, "close_session_ungroup");
          try {
            await runCtxStorage(chrome.tabs.remove(tabId), ctx, "close_session_remove");
          } catch (err) {
            if (err instanceof BridgeError) throw err;
            if (!String(err?.message || err).includes("No tab with id")) {
              failedTabIds.push(tabId);
              return;
            }
          }
          attachedTabs.delete(tabId);
          cancelPendingCleanupRetry(tabId);
          bumpNavGen(tabId);
          tabLogs.delete(tabId);
          tabRefGen.delete(tabId);
          await runCtxStorage(ownership.release(tabId), ctx, "close_session_release");
          closedTabIds.push(tabId);
        });
      }
      void saveRefGens();
      assertContextActive(ctx);
      if (
        failedTabIds.length === 0 &&
        ownership.getSessionTabs(sid).length === 0 &&
        getPendingCleanupTabsForSession(sid).length === 0 &&
        (activeSessionRegistrations.get(sid) || 0) === 0
      ) {
        await runCtxStorage(ownership.clearSession(sid), ctx, "clear_session");
      }
      assertContextActive(ctx);
      await maybeAutoCloseSessionMonitor(sid);
      return { ok: failedTabIds.length === 0, sessionId: sid, closedTabIds, releasedTabIds, failedTabIds };
    }

    case "wait_for": {
      assertContextActive(ctx);
      const sid = validateSessionId(params.sessionId);
      const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 10000, 200), 25000);
      const text = params.text ? String(params.text) : null;
      const selector = params.selector ? String(params.selector) : null;
      if (!text && !selector) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Provide either text or selector to wait for.");
      }
      const deadline = Math.min(Date.now() + timeoutMs, ctx?.deadline || Date.now() + timeoutMs);
      const tabId = await resolveOwnedTabId(params, { ctx, deadline });
      const expr = `(() => {
        const selOk = ${selector ? `Boolean(document.querySelector(${JSON.stringify(selector)}))` : "true"};
        const txtOk = ${text ? `Boolean(document.body && document.body.innerText.includes(${JSON.stringify(text)}))` : "true"};
        return selOk && txtOk;
      })()`;

      while (Date.now() < deadline) {
        assertContextActive(ctx);
        const budgetLeft = deadline - Date.now();
        if (budgetLeft <= 0) break;

        const probeCtx = {
          id: ctx?.id || null,
          deadline,
          socket: ctx?.socket || null,
          socketState: ctx?.socketState || null,
          aborted: Boolean(ctx?.aborted),
          abortError: ctx?.abortError || null,
          disconnected: Boolean(ctx?.disconnected),
          abortFns: new Set(),
          boundTabId: tabId,
          boundSid: sid,
          boundAllowBlank: false,
          boundNavGen: tabNavGen.get(tabId) || 0
        };
        const forwardAbort = (err) => {
          triggerContextAbort(
            probeCtx,
            err instanceof BridgeError ? err.code : ERROR_CODES.CANCELLED,
            err?.message || "Request cancelled."
          );
        };
        if (ctx?.abortFns) {
          ctx.abortFns.add(forwardAbort);
        }

        let matched = false;
        try {
          const lockWork = locks.withLock(`tab:${tabId}`, async () => {
            assertContextActive(probeCtx);
            await assertNotPaused(probeCtx);
            assertContextActive(probeCtx);
            if (Date.now() >= deadline) return false;
            ownership.assertOwned(tabId, sid);
            let liveTab;
            try {
              const tabGet = chrome.tabs.get(tabId);
              tabGet.catch(() => {});
              const tabBudget = Math.max(1, deadline - Date.now());
              liveTab = await raceWithBudgetAndCancel(tabGet, probeCtx, tabBudget, "__wait_for_tab_get_timeout__");
            } catch (err) {
              if (err?.message === "__wait_for_tab_get_timeout__") {
                return false;
              }
              if (err instanceof BridgeError) throw err;
              await boundedRelease(tabId, probeCtx);
              throw new BridgeError(ERROR_CODES.TAB_GONE, `Tab ${tabId} closed while waiting.`);
            }
            assertTabAllowed(liveTab, { allowBlank: false });
            assertContextActive(probeCtx);
            if (Date.now() >= deadline) return false;

            probeCtx.boundNavGen = tabNavGen.get(tabId) || 0;
            try {
              const res = await cdp(
                tabId,
                "Runtime.evaluate",
                { expression: expr, returnByValue: true },
                probeCtx
              );
              assertContextActive(probeCtx);
              if (Date.now() >= deadline) return false;
              return res.result?.value === true;
            } catch (err) {
              if (err instanceof BridgeError && err.code === ERROR_CODES.STALE_REF) {
                return false;
              }
              throw err;
            }
          });
          // Prevent unhandled rejection if lockWork rejects after raceWithBudgetAndCancel exits.
          lockWork.catch(() => {});

          matched = await raceWithBudgetAndCancel(lockWork, ctx, budgetLeft, "__wait_for_timeout__");
        } catch (err) {
          if (err?.message === "__wait_for_timeout__") {
            break;
          }
          throw err;
        } finally {
          if (ctx?.abortFns) {
            ctx.abortFns.delete(forwardAbort);
          }
          triggerContextAbort(probeCtx, ERROR_CODES.TIMEOUT, "wait_for probe ended.");
        }

        assertContextActive(ctx);
        if (matched && Date.now() < deadline) {
          return { ok: true, tabId, matched: true };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const sleepMs = Math.min(250, remaining);
        await sleepWithCancel(sleepMs, ctx);
      }
      assertContextActive(ctx);
      throw new BridgeError(
        ERROR_CODES.TIMEOUT,
        `Timed out after ${timeoutMs}ms waiting for ${selector ? `selector "${selector}"` : `text "${text}"`}`
      );
    }

    case "get_logs": {
      return withOwnedTab(params, { allowBlank: false, ctx }, async (tab) => {
        if (ctx?.boundTabId === tab.id && (tabNavGen.get(tab.id) || 0) !== ctx.boundNavGen) {
          throw new BridgeError(
            ERROR_CODES.STALE_REF,
            "Tab navigated before get_logs; retry against updated page."
          );
        }
        await ensureDebugger(tab.id, ctx);
        assertContextActive(ctx);
        if (ctx?.boundTabId === tab.id && (tabNavGen.get(tab.id) || 0) !== ctx.boundNavGen) {
          throw new BridgeError(
            ERROR_CODES.STALE_REF,
            "Tab navigated during get_logs; retry against updated page."
          );
        }
        const store = getTabLogStore(tab.id);
        const kind = params.type || "all";
        const limit = Math.min(Math.max(Number(params.limit) || 20, 1), MAX_LOGS);
        const levelFilter = params.level ? String(params.level).toLowerCase() : null;
        const urlFilter = params.urlContains ? String(params.urlContains).toLowerCase() : null;

        const out = { tabId: tab.id };
        if (store.networkWarning) {
          out.networkWarning = store.networkWarning;
        }
        if (kind === "all" || kind === "console") {
          let items = store.console;
          if (levelFilter) {
            items = items.filter((e) => String(e.level || "").toLowerCase() === levelFilter);
          }
          out.console = items.slice(-limit);
        }
        if (kind === "all" || kind === "network") {
          let items = store.network.map((e) => ({ ...e, url: redactUrl(e.url) }));
          if (urlFilter) {
            items = items.filter((e) => e.url.toLowerCase().includes(urlFilter));
          }
          out.network = items.slice(-limit);
        }
        if (params.clear) {
          if (kind === "all" || kind === "console") store.console = [];
          if (kind === "all" || kind === "network") {
            store.network = [];
            store.reqMap.clear();
          }
        }
        return out;
      });
    }

    case "record_start": {
      const sid = validateSessionId(params.sessionId);
      const recordingId = typeof params.recordingId === "string" && params.recordingId ? params.recordingId : "";
      if (!recordingId) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "recordingId is required.");
      }
      return withOwnedTab(params, { allowBlank: false, bindDocument: false, ctx }, async (tab) => {
        return locks.withLock(`rec:${tab.id}`, async () => {
          assertContextActive(ctx);
          if (activeRecordings.has(tab.id)) {
            throw new BridgeError(ERROR_CODES.ALREADY_RECORDING, `Tab ${tab.id} is already being recorded.`);
          }
          await ensureDebugger(tab.id, ctx);
          assertContextActive(ctx);
          const startGen = tabNavGen.get(tab.id) || 0;
          if (!focusEmulatedTabs.has(tab.id)) {
            try {
              await cdp(tab.id, "Emulation.setFocusEmulationEnabled", { enabled: true }, ctx);
              if (attachedTabs.has(tab.id) && (tabNavGen.get(tab.id) || 0) === startGen) {
                focusEmulatedTabs.add(tab.id);
              }
            } catch {
              // Non-fatal
            }
          }
          const startedAt = Date.now();
          // Restart screencast at requested recording quality if Live Monitor had opened a lower-res stream.
          if (screencastTabs.has(tab.id)) {
            await chrome.debugger.sendCommand({ tabId: tab.id }, "Page.stopScreencast").catch(() => {});
            screencastTabs.delete(tab.id);
          }
          activeRecordings.set(tab.id, {
            recordingId,
            sid,
            tabId: tab.id,
            startedAt,
            frameCount: 0,
            title: tab.title || ""
          });
          updateActionBadge();
          try {
            await cdp(
              tab.id,
              "Page.startScreencast",
              {
                format: "jpeg",
                quality: Number(params.quality) || 75,
                maxWidth: Number(params.maxWidth) || 1280,
                maxHeight: Number(params.maxHeight) || 720,
                everyNthFrame: Number(params.everyNthFrame) || 1
              },
              ctx
            );
            screencastTabs.add(tab.id);
            syncAllMonitorPorts({ startStream: true });
          } catch (err) {
            activeRecordings.delete(tab.id);
            updateActionBadge();
            if ((monitorSubscribersByTab.get(tab.id)?.size || 0) > 0) {
              void startMonitorScreencastForTab(tab.id);
            }
            throw err;
          }
          // Best-effort nudge so a static background tab emits frame #0 immediately.
          const nudgeNonce = Math.random().toString(36).slice(2, 10);
          void chrome.debugger
            .sendCommand({ tabId: tab.id }, "Runtime.evaluate", {
              expression: `(() => { const d = document.createElement('div'); d.setAttribute('data-cdpdeck-rec-nudge', ${JSON.stringify(nudgeNonce)}); d.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;pointer-events:none;background:transparent;will-change:transform;transform:translateZ(0);z-index:-2147483647'; (document.body||document.documentElement)?.appendChild(d); setTimeout(() => d.remove(), 50); return true; })()`,
              returnByValue: true
            })
            .catch(() => {});
          return {
            recordingId,
            tabId: tab.id,
            sessionId: sid,
            url: redactUrl(tab.url || ""),
            title: tab.title || "",
            startedAt
          };
        });
      });
    }

    case "record_stop": {
      const sid = validateSessionId(params.sessionId);
      let targetTabId = params.tabId != null ? Number(params.tabId) : null;
      if (targetTabId != null) {
        ownership.assertOwned(targetTabId, sid);
      } else {
        for (const rec of activeRecordings.values()) {
          if (rec.sid === sid) {
            targetTabId = rec.tabId;
            break;
          }
        }
      }
      if (targetTabId == null || !activeRecordings.has(targetTabId)) {
        throw new BridgeError(ERROR_CODES.NOT_RECORDING, `No active recording on session ${sid}.`);
      }
      const stopped = await stopTabRecording(targetTabId, {
        reason: "stopped",
        notifyLeader: false,
        stopCdp: true
      });
      return { stopped: true, tabId: targetTabId, recordingId: stopped?.recordingId || null };
    }

    case "monitor_open": {
      const sid = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : null;
      const tabId = params.tabId != null && Number.isFinite(Number(params.tabId)) ? Number(params.tabId) : null;
      return openMonitorWindow({ focused: Boolean(params.focused), sid, tabId });
    }

    case "monitor_close": {
      const sid = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : null;
      return closeMonitorWindow({ sid });
    }

    case "monitor_status": {
      const sid = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : null;
      return getMonitorStatus({ sid });
    }

    case "panel_state":
      return handlePanelState(params);

    case "panel_control":
      return handlePanelControl(params);

    case "panel_input":
      return handlePanelInput(params);

    default:
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Unknown bridge method: ${method}`);
  }
}

// ---- WebSocket Connection to Local MCP Server ----

const HEX_64_RE = /^[0-9a-f]{64}$/i;

function randomHex32() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function computeHmacSha256Hex(token, message) {
  if (typeof token !== "string" || !HEX_64_RE.test(token)) return "";
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(token.toLowerCase()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  const bytes = new Uint8Array(sig);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (!HEX_64_RE.test(a) || !HEX_64_RE.test(b)) return false;
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  let diff = 0;
  for (let i = 0; i < al.length; i++) {
    diff |= al.charCodeAt(i) ^ bl.charCodeAt(i);
  }
  return diff === 0;
}

async function connectWs() {
  if (
    wsConnecting ||
    (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))
  ) {
    return;
  }
  wsConnecting = true;
  let settings;
  try {
    settings = await runCtxStorage(getSettings(), null, "ws_settings", 3000);
  } catch {
    wsConnecting = false;
    scheduleReconnect();
    return;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    wsConnecting = false;
    return;
  }

  const bridgeToken =
    typeof BRIDGE_CONFIG?.token === "string" && HEX_64_RE.test(BRIDGE_CONFIG.token)
      ? BRIDGE_CONFIG.token.toLowerCase()
      : "";
  if (!bridgeToken) {
    wsConnecting = false;
    scheduleReconnect();
    return;
  }

  const url = `ws://127.0.0.1:${settings.port}/extension`;
  let socket;
  try {
    socket = new WebSocket(url);
  } catch {
    wsConnecting = false;
    scheduleReconnect();
    return;
  }

  ws = socket;
  wsConnecting = false;
  const socketState = {
    authenticated: false,
    challengeHandled: false,
    expectedServerProof: "",
    authTimer: null,
    activeContexts: new Map(), // id -> ctx
    cancelledTokens: new Map() // id -> Symbol
  };

  socket.onopen = () => {
    if (ws !== socket) {
      try {
        socket.close();
      } catch {
        // ignore
      }
      return;
    }
    wsLastSeen = Date.now();
    // Wait for leader challenge and complete mutual HMAC-SHA256 authentication
    // before marking connected or accepting any bridge requests.
    socketState.authTimer = setTimeout(() => {
      if (ws === socket && !socketState.authenticated) {
        try {
          socket.close(4001, "Authentication timeout");
        } catch {
          // ignore
        }
      }
    }, 5000);
  };

  socket.onmessage = async (event) => {
    if (ws !== socket) return;
    wsLastSeen = Date.now();
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

    if (!socketState.authenticated) {
      if (msg.type === "challenge") {
        if (socketState.challengeHandled) return;
        socketState.challengeHandled = true;
        if (
          msg.role !== "leader" ||
          msg.protocol !== BRIDGE_PROTOCOL_VERSION ||
          !HEX_64_RE.test(String(msg.nonce || ""))
        ) {
          try {
            socket.close(4002, "PROTOCOL_MISMATCH");
          } catch {
            // ignore
          }
          return;
        }
        const extensionId = chrome.runtime.id;
        const clientNonce = randomHex32();
        const clientProof = await computeHmacSha256Hex(
          bridgeToken,
          `cdpdeck-v2:extension:${extensionId}:${msg.nonce}:${clientNonce}`
        );
        socketState.expectedServerProof = await computeHmacSha256Hex(
          bridgeToken,
          `cdpdeck-v2:leader-ext:${extensionId}:${msg.nonce}:${clientNonce}`
        );
        if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        const manifestVersion = chrome.runtime.getManifest?.().version_name || chrome.runtime.getManifest?.().version || "0.4.0-dev";
        socket.send(
          JSON.stringify({
            type: "hello",
            role: "extension",
            name: "cdpdeck",
            protocol: BRIDGE_PROTOCOL_VERSION,
            extensionId,
            version: manifestVersion,
            clientNonce,
            proof: clientProof
          })
        );
        return;
      }

      if (msg.type === "hello_ok") {
        if (
          msg.protocol !== BRIDGE_PROTOCOL_VERSION ||
          !socketState.expectedServerProof ||
          !timingSafeEqualHex(msg.proof, socketState.expectedServerProof)
        ) {
          try {
            socket.close(4001, "UNAUTHORIZED");
          } catch {
            // ignore
          }
          return;
        }
        if (socketState.authTimer) {
          clearTimeout(socketState.authTimer);
          socketState.authTimer = null;
        }
        socketState.authenticated = true;
        wsConnected = true;
        wsAttempt = 0;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        updateActionBadge();
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          if (Date.now() - wsLastSeen > DEAD_MS) {
            try {
              socket.close();
            } catch {
              // ignore
            }
            return;
          }
          socket.send(JSON.stringify({ type: "ping" }));
        }, HEARTBEAT_MS);
        return;
      }
      return;
    }

    if (msg.type === "ping") {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "pong" }));
      }
      return;
    }
    if (msg.type === "pong") {
      return;
    }
    if (msg.type === "screencast_frame_ack" && msg.tabId != null) {
      const ackTabId = Number(msg.tabId);
      void chrome.debugger
        .sendCommand({ tabId: ackTabId }, "Page.screencastFrameAck", {
          sessionId: msg.cdpSessionId
        })
        .catch(() => {});
      if (msg.stop === true) {
        void locks.withLock(`rec:${ackTabId}`, async () => {
          const rec = activeRecordings.get(ackTabId);
          if (rec && (!msg.recordingId || rec.recordingId === msg.recordingId)) {
            activeRecordings.delete(ackTabId);
            updateActionBadge();
          }
          if (shouldStopScreencast(ackTabId, { activeRecordings, monitorSubscribersByTab, panelSubscribersByTab })) {
            screencastTabs.delete(ackTabId);
            if (attachedTabs.has(ackTabId)) {
              const stopCmd = chrome.debugger.sendCommand({ tabId: ackTabId }, "Page.stopScreencast").catch(() => {});
              await Promise.race([stopCmd, new Promise((r) => setTimeout(r, 500))]);
            }
          }
          syncAllMonitorPorts({ startStream: !pausedFlag });
        });
      }
      return;
    }
    if (msg.type === "cancel" && msg.id != null) {
      const cid = String(msg.id);
      const token = Symbol("cancel");
      socketState.cancelledTokens.set(cid, token);
      const activeCtx = socketState.activeContexts.get(cid);
      if (activeCtx) triggerContextAbort(activeCtx, ERROR_CODES.CANCELLED, "Request cancelled.");
      setTimeout(() => {
        if (socketState.cancelledTokens.get(cid) === token) {
          socketState.cancelledTokens.delete(cid);
        }
      }, 60000);
      return;
    }
    if (msg.type === "request" && msg.id != null) {
      const id = String(msg.id);
      const deadline = Number(msg.params?.__deadline) || Date.now() + 30000;
      const ctx = {
        id,
        deadline,
        socket,
        socketState,
        aborted: false,
        disconnected: false,
        abortFns: new Set()
      };
      socketState.activeContexts.set(id, ctx);
      const sendSafeResponse = (respObj) => {
        if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        const MAX_WS_RESPONSE_BYTES = 15 * 1024 * 1024;
        const isOversized = (str) =>
          str.length > MAX_WS_RESPONSE_BYTES ||
          (str.length * 3 > MAX_WS_RESPONSE_BYTES &&
            new TextEncoder().encode(str).byteLength > MAX_WS_RESPONSE_BYTES);
        let payload = JSON.stringify(respObj);
        if (!isOversized(payload)) {
          socket.send(payload);
          return;
        }
        const fallbackErr = respObj.ok
          ? toErrorPayload(
              new BridgeError(
                ERROR_CODES.INTERNAL,
                "Response exceeds maximum bridge message size (15 MiB); reduce screenshot or snapshot size."
              )
            )
          : {
              code: String(respObj.error?.code || ERROR_CODES.INTERNAL).slice(0, 64),
              message: `${String(respObj.error?.message || "Error response too large").slice(0, 2000)}... [truncated]`,
              retryable: Boolean(respObj.error?.retryable)
            };
        socket.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: fallbackErr }));
      };
      let cmdOk = false;
      let cmdErrCode = null;
      let cmdResult = null;
      try {
        cmdResult = await handleCommand(msg.method, msg.params || {}, ctx);
        cmdOk = true;
        sendSafeResponse({ type: "response", id: msg.id, ok: true, result: cmdResult });
      } catch (err) {
        const errPayload = toErrorPayload(err);
        cmdErrCode = errPayload?.code || "INTERNAL";
        sendSafeResponse({ type: "response", id: msg.id, ok: false, error: errPayload });
      } finally {
        if (socketState.activeContexts.get(id) === ctx) {
          socketState.activeContexts.delete(id);
          socketState.cancelledTokens.delete(id);
        }
        ctx.abortFns.clear();
        if (MONITOR_ACTIVITY_METHODS.has(msg.method)) {
          const p = msg.params || {};
          const actTabId =
            cmdResult?.tabId ??
            cmdResult?.closedTabId ??
            (p.tabId != null ? Number(p.tabId) : null) ??
            (typeof p.sessionId === "string" ? ownership.pickDefaultTab(p.sessionId) : null);
          lastActivity = {
            tabId: actTabId ?? null,
            sid: typeof p.sessionId === "string" ? p.sessionId : null,
            method: msg.method,
            summary: formatActivitySummary(msg.method, p, cmdOk, cmdErrCode),
            ok: cmdOk,
            ts: Date.now()
          };
          if (actTabId != null && ownership.getTab(actTabId)) {
            lastActiveTabId = actTabId;
          }
          broadcastMonitorActivity(lastActivity);
          syncAllMonitorPorts({ startStream: !pausedFlag });
          if (cmdOk && !pausedFlag && MONITOR_AUTO_OPEN_METHODS.has(msg.method)) {
            const actSid = typeof p.sessionId === "string" && p.sessionId.trim() ? p.sessionId.trim() : null;
            const actKey = monitorKeyFor(actSid);
            if (!monitorWindowsByKey.has(actKey) && !monitorWindowsByKey.has("auto")) {
              void getSettings()
                .then((s) => {
                  if (
                    s.autoOpenMonitor &&
                    !pausedFlag &&
                    !monitorWindowsByKey.has(actKey) &&
                    !monitorWindowsByKey.has("auto")
                  ) {
                    void openMonitorWindow({ focused: false, sid: actSid });
                  }
                })
                .catch(() => {});
            }
          }
        }
      }
    }
  };

  socket.onclose = () => {
    if (socketState.authTimer) {
      clearTimeout(socketState.authTimer);
      socketState.authTimer = null;
    }
    for (const c of socketState.activeContexts.values()) {
      c.disconnected = true;
      triggerContextAbort(c, ERROR_CODES.CANCELLED, "Bridge connection closed.");
    }
    socketState.cancelledTokens.clear();
    if (ws !== socket) return;
    wsConnected = false;
    ws = null;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    void stopAllRecordings({ reason: "disconnected", notifyLeader: false, stopCdp: true });
    updateActionBadge();
    scheduleReconnect();
  };

  socket.onerror = () => {
    try {
      socket.close();
    } catch {
      // ignore
    }
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = computeBackoffMs(wsAttempt);
  wsAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectWs();
  }, delay);
}

chrome.alarms.create("cdpdeck-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "cdpdeck-keepalive") {
    void ensureReady().then(() => connectWs(), () => {});
  }
});

chrome.runtime.onInstalled.addListener(() => void ensureReady().then(() => connectWs(), () => {}));
chrome.runtime.onStartup.addListener(() => void ensureReady().then(() => connectWs(), () => {}));

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "cdpdeck-monitor") return;
  const info = { key: "auto", boundSid: null, mode: "auto", pinnedSid: null, pinnedTabId: null, subscribedTabId: null };
  monitorPorts.set(port, info);

  void ensureReady()
    .then(() => syncPortSubscription(port, { startStream: !pausedFlag }))
    .catch(() => {});

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "MONITOR_CONFIGURE") {
      const boundSid = typeof msg.boundSid === "string" && msg.boundSid.trim() ? msg.boundSid.trim() : null;
      info.boundSid = boundSid;
      info.key = monitorKeyFor(boundSid);
      info.mode = msg.mode === "pin_tab" || msg.mode === "pin_session" ? msg.mode : boundSid ? "pin_session" : "auto";
      info.pinnedSid = boundSid || (typeof msg.pinnedSid === "string" && msg.pinnedSid ? msg.pinnedSid : null);
      info.pinnedTabId = msg.pinnedTabId != null && Number.isFinite(Number(msg.pinnedTabId)) ? Number(msg.pinnedTabId) : null;
      void ensureReady()
        .then(() => syncPortSubscription(port, { startStream: !pausedFlag }))
        .catch(() => {});
    } else if (msg.type === "MONITOR_REFRESH") {
      void ensureReady()
        .then(() => syncPortSubscription(port, { startStream: !pausedFlag }))
        .catch(() => {});
    }
  });

  port.onDisconnect.addListener(() => {
    const oldTabId = info.subscribedTabId;
    detachPortFromTab(port, oldTabId);
    monitorPorts.delete(port);
    if (oldTabId != null) {
      void releaseScreencastIfUnused(oldTabId, { stopCdp: true });
    }
  });
});

// ---- Popup RPC ----
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;
  (async () => {
    try {
      await ensureReady();
    } catch (err) {
      sendResponse({ ok: false, retryable: true, error: String(err?.message || err) });
      return;
    }
    if (msg.type === "POPUP_GET_STATE") {
      const settings = await getSettings();
      const groups = await chrome.tabGroups.query({});
      const ownState = ownership.snapshotState();
      const ownedGroupIds = ownership.getAllOwnedGroupIds();
      const agyGroups = [];
      const groupedTabIds = new Set();
      for (const g of groups) {
        if (ownedGroupIds.has(g.id)) {
          const tabs = await chrome.tabs.query({ groupId: g.id });
          for (const t of tabs) groupedTabIds.add(t.id);
          agyGroups.push({
            groupId: g.id,
            sessionId: ownership.getSessionIdForGroupId(g.id),
            title: g.title || "Deck",
            color: g.color,
            tabCount: tabs.length,
            firstTabId: tabs[0]?.id ?? null,
            windowId: g.windowId
          });
        }
      }
      // Also surface any ungrouped tabs retained due to pause (or queued for cleanup retry) so the user can close them from the popup.
      const ungroupedBySid = new Map();
      const seenUngroupedTabs = new Set();
      for (const [idStr, entry] of Object.entries(ownState.tabs)) {
        const tid = Number(idStr);
        if (entry.pendingPauseCleanup && !groupedTabIds.has(tid)) {
          seenUngroupedTabs.add(tid);
          if (!ungroupedBySid.has(entry.sid)) ungroupedBySid.set(entry.sid, []);
          ungroupedBySid.get(entry.sid).push({ tabId: tid, windowId: entry.windowId });
        }
      }
      for (const [tid, rec] of pendingCleanupRetries.entries()) {
        if (rec?.spec?.sid && !groupedTabIds.has(tid) && !seenUngroupedTabs.has(tid)) {
          seenUngroupedTabs.add(tid);
          if (!ungroupedBySid.has(rec.spec.sid)) ungroupedBySid.set(rec.spec.sid, []);
          ungroupedBySid.get(rec.spec.sid).push({ tabId: tid, windowId: rec.spec.windowId ?? null });
        }
      }
      for (const [sid, list] of ungroupedBySid.entries()) {
        agyGroups.push({
          groupId: null,
          sessionId: sid,
          title: ownership.getTitle(sid) || formatGroupTitle(sid),
          color: hashSessionColor(sid),
          tabCount: list.length,
          firstTabId: list[0]?.tabId ?? null,
          windowId: list[0]?.windowId ?? null
        });
      }
      sendResponse({
        connected: wsConnected,
        settings,
        groups: agyGroups,
        activeRecordings: Array.from(activeRecordings.values()).map((r) => ({ ...r })),
        remainingAttached: getTrackedDebuggerTabs(),
        monitorOpen: monitorWindowsByKey.size > 0
      });
    } else if (msg.type === "POPUP_SET_SETTINGS") {
      const response = await locks.withLock("popup:settings", async () => {
        const hadEnabledPatch = msg.patch.enabled === false || msg.patch.enabled === true;
        let myPauseGen = pauseSettingGen;
        if (msg.patch.enabled === false) {
          pauseSettingGen += 1;
          myPauseGen = pauseSettingGen;
          pausedFlag = true;
        } else if (msg.patch.enabled === true) {
          pauseSettingGen += 1;
          myPauseGen = pauseSettingGen;
          pausedFlag = false;
          if (pauseRetryTimer) {
            clearTimeout(pauseRetryTimer);
            pauseRetryTimer = null;
          }
        }
        try {
          await chrome.storage.local.set(msg.patch);
          if (hadEnabledPatch) {
            lastCommittedPaused = pausedFlag;
          }
        } catch (err) {
          if (hadEnabledPatch) {
            pausedFlag = lastCommittedPaused;
            if (pausedFlag && getTrackedDebuggerTabs().length > 0) {
              schedulePauseRetry(pauseSettingGen);
            }
          }
          return {
            ok: false,
            retryable: true,
            error: `保存设置失败: ${err?.message || err}`
          };
        }
        let pauseResult = null;
        if (msg.patch.enabled === false) {
          pauseResult = await pauseAndDetachAll(myPauseGen);
        }
        if (hadEnabledPatch) {
          updateActionBadge();
        }
        if (msg.patch.port != null) {
          const old = ws;
          ws = null;
          wsConnected = false;
          if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
          }
          try {
            old?.close();
          } catch {
            // ignore
          }
          void connectWs();
        }
        if (pauseResult && !pauseResult.ok && pauseResult.remainingAttached.length > 0) {
          return {
            ok: false,
            retryable: true,
            remainingAttached: pauseResult.remainingAttached,
            error: `仍有 ${pauseResult.remainingAttached.length} 个标签页调试器未能立即分离，后台正在重试`
          };
        }
        return { ok: true };
      });
      sendResponse(response);
    } else if (msg.type === "POPUP_RECONNECT") {
      const old = ws;
      ws = null;
      wsConnected = false;
      wsAttempt = 0;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      try {
        old?.close();
      } catch {
        // ignore
      }
      void connectWs();
      sendResponse({ ok: true });
    } else if (msg.type === "POPUP_CLOSE_GROUP") {
      let tabs = [];
      let expectedGroupSid = null;
      if (msg.groupId != null) {
        const liveGroupOwnerSid = ownership.getSessionIdForGroupId(msg.groupId);
        // Require a live matching ownership mapping for group-row closes so stale or reused groupIds never destroy another session's tabs.
        if (!liveGroupOwnerSid || (msg.sessionId && liveGroupOwnerSid !== msg.sessionId)) {
          sendResponse({ ok: true });
          return;
        }
        expectedGroupSid = liveGroupOwnerSid;
        tabs = await chrome.tabs.query({ groupId: msg.groupId });
      } else if (msg.sessionId) {
        const seenIds = new Set();
        for (const e of ownership.getSessionTabs(msg.sessionId)) {
          if (e.pendingPauseCleanup && !seenIds.has(e.tabId)) {
            seenIds.add(e.tabId);
            tabs.push({ id: e.tabId });
          }
        }
        for (const e of getPendingCleanupTabsForSession(msg.sessionId)) {
          if (!seenIds.has(e.tabId)) {
            seenIds.add(e.tabId);
            tabs.push({ id: e.tabId });
          }
        }
      }
      const failedErrors = [];
      for (const t of tabs) {
        await locks.withLock(`tab:${t.id}`, async () => {
          let liveTab;
          try {
            liveTab = await runCtxStorage(chrome.tabs.get(t.id), null, "popup_tab_get", 2000);
          } catch (err) {
            const errMsg = String(err?.message || err);
            if (!errMsg.includes("No tab with id")) {
              failedErrors.push(`tab ${t.id}: ${errMsg}`);
            } else if (msg.groupId == null) {
              cancelPendingCleanupRetry(t.id);
              try {
                await runCtxStorage(
                  ownership.release(t.id, { markPendingOnRollback: true }),
                  null,
                  "popup_release_gone",
                  1500
                );
              } catch (relErr) {
                failedErrors.push(`tab ${t.id}: ${relErr?.message || relErr}`);
              }
            }
            return;
          }
          const entry = ownership.getTab(t.id);
          const queued = pendingCleanupRetries.get(t.id);
          // Confirm live membership in the selected row BEFORE cancelling any queued recovery retry.
          if (msg.groupId != null) {
            if (liveTab.groupId !== msg.groupId) return;
            const groupOwnerSid = ownership.getSessionIdForGroupId(msg.groupId);
            if (!groupOwnerSid || groupOwnerSid !== expectedGroupSid) return;
            if (entry && entry.sid !== groupOwnerSid) {
              // Tab belongs to a different session moved into this group; move it out without closing or releasing the other session's ownership.
              const otherGid = ownership.getGroupId(entry.sid, liveTab.windowId);
              try {
                if (otherGid != null && otherGid !== msg.groupId) {
                  await runCtxStorage(
                    chrome.tabs.group({ groupId: otherGid, tabIds: [t.id] }),
                    null,
                    "popup_restore_other_session_group",
                    1000
                  );
                } else {
                  await runCtxStorage(chrome.tabs.ungroup(t.id), null, "popup_ungroup_other_session", 1000);
                }
              } catch (err) {
                const msgStr = String(err?.message || err);
                if (!msgStr.includes("No tab with id") && !msgStr.includes("not in a group")) {
                  failedErrors.push(`tab ${t.id}: ${msgStr}`);
                }
              }
              return;
            }
            if (!entry && queued?.spec?.sid && groupOwnerSid && queued.spec.sid !== groupOwnerSid) {
              // Queued recovery belongs to a different session; ungroup from this group without cancelling the other session's recovery.
              try {
                await runCtxStorage(chrome.tabs.ungroup(t.id), null, "popup_ungroup_other_queued", 1000);
              } catch (err) {
                const msgStr = String(err?.message || err);
                if (!msgStr.includes("No tab with id") && !msgStr.includes("not in a group")) {
                  failedErrors.push(`tab ${t.id}: ${msgStr}`);
                }
              }
              return;
            }
          } else {
            const matchesOwned = Boolean(entry && entry.sid === msg.sessionId && entry.pendingPauseCleanup);
            const matchesQueued = Boolean(!entry && queued?.spec?.sid === msg.sessionId);
            if (!matchesOwned && !matchesQueued) return;
            const liveOwnedGroupIds = ownership.getAllOwnedGroupIds();
            if (liveTab.groupId != null && liveTab.groupId >= 0 && liveOwnedGroupIds.has(liveTab.groupId)) {
              // Skip tabs already displayed in a mapped group row so closing an ungrouped row never touches them.
              return;
            }
          }
          const effectiveOrigin = entry?.origin || queued?.spec?.origin || null;
          if (!effectiveOrigin) {
            // Unowned tab still in msg.groupId; ungroup and wait for any queued release to settle.
            try {
              await runCtxStorage(chrome.tabs.ungroup(t.id), null, "popup_ungroup_unowned", 1000);
            } catch (err) {
              const msgStr = String(err?.message || err);
              if (!msgStr.includes("No tab with id") && !msgStr.includes("not in a group")) {
                failedErrors.push(`tab ${t.id}: ${msgStr}`);
                return;
              }
            }
            cancelPendingCleanupRetry(t.id);
            try {
              await runCtxStorage(
                ownership.release(t.id, { markPendingOnRollback: true }),
                null,
                "popup_release_unowned",
                1500
              );
            } catch (relErr) {
              failedErrors.push(`tab ${t.id}: ${relErr?.message || relErr}`);
            }
            return;
          }
          if (effectiveOrigin === "attached") {
            await stopTabRecording(t.id, { reason: "tab_closed", notifyLeader: true, stopCdp: true });
            try {
              await releaseAttachedTab(t.id, null, {
                forceUngroup: true,
                strict: true,
                expectedGroupId: msg.groupId != null ? msg.groupId : null
              });
            } catch (err) {
              failedErrors.push(`tab ${t.id}: ${err?.message || err}`);
            }
            return;
          }
          await stopTabRecording(t.id, { reason: "tab_closed", notifyLeader: true, stopCdp: true });
          await ungroupTabBeforeRemove(t.id, null, "popup_tab_ungroup", 800);
          try {
            await runCtxStorage(chrome.tabs.remove(t.id), null, "popup_tab_remove", 2000);
          } catch (err) {
            const errMsg = String(err?.message || err);
            if (!errMsg.includes("No tab with id")) {
              failedErrors.push(`tab ${t.id}: ${errMsg}`);
              return;
            }
          }
          attachedTabs.delete(t.id);
          cancelPendingCleanupRetry(t.id);
          bumpNavGen(t.id);
          tabLogs.delete(t.id);
          tabRefGen.delete(t.id);
          try {
            await runCtxStorage(
              ownership.release(t.id, { markPendingOnRollback: true }),
              null,
              "popup_release_removed",
              1500
            );
          } catch (relErr) {
            failedErrors.push(`tab ${t.id}: ${relErr?.message || relErr}`);
          }
        });
      }
      void saveRefGens();
      const anyFailed = failedErrors.length > 0;
      try {
        const remaining = msg.groupId != null ? await chrome.tabs.query({ groupId: msg.groupId }) : [];
        if (!anyFailed && msg.groupId != null && remaining.length === 0) {
          await Promise.race([
            ownership.removeGroupId(msg.groupId).catch(() => {}),
            new Promise((r) => setTimeout(r, 1000))
          ]);
        }
        if (expectedGroupSid) {
          void maybeAutoCloseSessionMonitor(expectedGroupSid);
        }
        if (anyFailed) {
          sendResponse({ ok: false, retryable: true, error: failedErrors.join("; ") });
        } else {
          sendResponse({ ok: true });
        }
      } catch (err) {
        sendResponse({ ok: false, retryable: true, error: String(err?.message || err) });
      }
    } else if (msg.type === "POPUP_FOCUS_GROUP") {
      if (msg.firstTabId != null) {
        await chrome.tabs.update(msg.firstTabId, { active: true });
        await chrome.windows.update(msg.windowId, { focused: true });
      }
      sendResponse({ ok: true });
    } else if (msg.type === "POPUP_OPEN_MONITOR") {
      try {
        const res = await openMonitorWindow({
          focused: msg.focused !== false,
          sid: typeof msg.sid === "string" ? msg.sid : null,
          tabId: msg.tabId != null ? Number(msg.tabId) : null
        });
        sendResponse(res);
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    } else if (msg.type === "POPUP_STOP_RECORDING") {
      const tabId = Number(msg.tabId);
      const rec = await stopTabRecording(tabId, {
        reason: "user_stopped",
        notifyLeader: true,
        stopCdp: true
      });
      sendResponse({ ok: true, stopped: Boolean(rec) });
    }
  })();
  return true;
});
