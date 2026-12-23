// Pure ES module for Live Monitor helpers (no top-level chrome.* access).
import { redactUrl } from "./policy.js";

function shortTarget(params = {}) {
  if (typeof params.ref === "string" && params.ref.trim()) {
    return `[${params.ref.trim()}]`;
  }
  if (typeof params.selector === "string" && params.selector.trim()) {
    const s = params.selector.trim();
    return s.length > 28 ? `${s.slice(0, 27)}…` : s;
  }
  return "";
}

function shortHostPath(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  const redacted = redactUrl(rawUrl.trim());
  return redacted.length > 56 ? `${redacted.slice(0, 55)}…` : redacted;
}

export function formatActivitySummary(method, params = {}, ok = true, errCode = null) {
  const target = shortTarget(params);
  let text;
  switch (method) {
    case "open_tab": {
      const u = shortHostPath(params.url);
      text = u ? `打开标签 ${u}` : "打开空白标签";
      break;
    }
    case "attach_tab":
      text = params.tabId != null ? `接管标签 #${params.tabId}` : "接管已有标签";
      break;
    case "navigate": {
      const u = shortHostPath(params.url);
      text = u ? `跳转到 ${u}` : "页面跳转";
      break;
    }
    case "click":
      text = target ? `点击 ${target}` : "点击元素";
      break;
    case "hover":
      text = target ? `悬停 ${target}` : "悬停元素";
      break;
    case "type":
      if (params.redactResult) {
        text = target ? `输入 ${target}（已脱敏）` : "输入（已脱敏）";
      } else {
        text = target ? `输入文本 ${target}` : "输入文本";
      }
      break;
    case "press_key": {
      const k = typeof params.key === "string" && params.key.trim() ? params.key.trim().slice(0, 20) : "";
      text = k ? `按键 ${k}` : "按键操作";
      break;
    }
    case "select_option":
      text = target ? `选择选项 ${target}` : "选择选项";
      break;
    case "scroll": {
      const dirMap = { up: "上", down: "下", left: "左", right: "右" };
      const d = dirMap[params.direction] || "";
      text = d ? `向${d}滚动` : "滚动页面";
      break;
    }
    case "upload_file": {
      const count = Array.isArray(params.files) ? params.files.length : 0;
      text = count > 0 ? `静默上传 ${count} 个文件` : "静默上传文件";
      break;
    }
    case "snapshot":
      text = "读取页面快照";
      break;
    case "screenshot":
      text = params.fullPage ? "截取长图" : "后台截图";
      break;
    case "wait_for":
      text = "等待页面状态";
      break;
    case "get_logs":
      text = "读取日志与请求";
      break;
    case "evaluate":
      text = "执行页面脚本";
      break;
    case "record_start":
      text = "开始后台录屏";
      break;
    case "record_stop":
      text = "停止后台录屏";
      break;
    case "close_tab":
      text = "关闭/释放标签";
      break;
    case "close_session":
      text = "清理会话标签组";
      break;
    default:
      text = String(method || "操作");
      break;
  }
  if (!ok && errCode) {
    return `${text}（${errCode}）`;
  }
  return text;
}

export function monitorKeyFor(sid) {
  return typeof sid === "string" && sid.trim() ? `sid:${sid.trim()}` : "auto";
}

export function parseMonitorHash(rawHash) {
  const hash = String(rawHash || "").replace(/^#/, "");
  const params = new URLSearchParams(hash);
  const rawTab = params.get("tab");
  const rawSid = params.get("sid");
  const boundSid = rawSid && rawSid.trim() ? rawSid.trim() : null;
  const pinnedTabId = rawTab && /^\d+$/.test(rawTab) ? Number(rawTab) : null;
  const key = monitorKeyFor(boundSid);
  if (pinnedTabId != null) {
    return { key, boundSid, mode: "pin_tab", pinnedTabId, pinnedSid: boundSid };
  }
  if (boundSid) {
    return { key, boundSid, mode: "pin_session", pinnedSid: boundSid, pinnedTabId: null };
  }
  return { key: "auto", boundSid: null, mode: "auto", pinnedSid: null, pinnedTabId: null };
}

export function computeMonitorWindowBounds(refWin, { width = 480, height = 360, margin = 24, slotIndex = 0 } = {}) {
  const safeW = Math.max(320, Math.round(Number(width) || 480));
  const safeH = Math.max(240, Math.round(Number(height) || 360));
  const safeMargin = Math.max(0, Math.round(Number(margin) || 24));
  const slot = Math.max(0, Math.floor(Number(slotIndex) || 0));
  const winLeft = Number.isFinite(refWin?.left) ? refWin.left : 0;
  const winTop = Number.isFinite(refWin?.top) ? refWin.top : 0;
  const winW = Number.isFinite(refWin?.width) && refWin.width > 0 ? refWin.width : 1280;
  const winH = Number.isFinite(refWin?.height) && refWin.height > 0 ? refWin.height : 800;

  const baseLeft = Math.max(0, Math.round(winLeft + winW - safeW - safeMargin));
  const baseTop = Math.max(0, Math.round(winTop + winH - safeH - safeMargin));
  if (slot === 0) {
    return { width: safeW, height: safeH, left: baseLeft, top: baseTop };
  }

  const minLeft = Math.max(0, Math.round(winLeft + safeMargin));
  const minTop = Math.max(0, Math.round(winTop + safeMargin));
  const stackedTop = Math.round(baseTop - slot * (safeH + 16));
  if (stackedTop >= minTop) {
    return { width: safeW, height: safeH, left: baseLeft, top: stackedTop };
  }

  const cascade = (slot % 6) * 36;
  return {
    width: safeW,
    height: safeH,
    left: Math.max(minLeft, baseLeft - cascade),
    top: Math.max(minTop, baseTop - cascade)
  };
}

export function shouldStopScreencast(
  tabId,
  { activeRecordings, monitorSubscribersByTab, panelSubscribersByTab = null, now = Date.now() }
) {
  if (activeRecordings?.has?.(tabId)) return false;
  const subs = monitorSubscribersByTab?.get?.(tabId);
  if (subs && subs.size > 0) return false;
  const panelExp = panelSubscribersByTab?.get?.(tabId);
  if (Number.isFinite(panelExp) && panelExp > now) return false;
  return true;
}

export function resolveMonitorTargetTab({
  mode = "auto",
  pinnedTabId = null,
  pinnedSid = null,
  lastActiveTabId = null,
  ownedTabs = []
} = {}) {
  if (!Array.isArray(ownedTabs) || ownedTabs.length === 0) return null;

  if (mode === "pin_tab") {
    if (pinnedTabId == null) return null;
    const hit = ownedTabs.find((t) => t.tabId === pinnedTabId);
    return hit ? hit.tabId : null;
  }

  if (mode === "pin_session") {
    if (!pinnedSid) return null;
    const sessionTabs = ownedTabs.filter((t) => t.sid === pinnedSid);
    if (sessionTabs.length === 0) return null;
    if (lastActiveTabId != null && sessionTabs.some((t) => t.tabId === lastActiveTabId)) {
      return lastActiveTabId;
    }
    sessionTabs.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    return sessionTabs[0].tabId;
  }

  // Default: "auto"
  if (lastActiveTabId != null && ownedTabs.some((t) => t.tabId === lastActiveTabId)) {
    return lastActiveTabId;
  }
  const sorted = ownedTabs.slice().sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
  return sorted[0].tabId;
}
