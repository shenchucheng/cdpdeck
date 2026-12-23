const COLOR_HEX = {
  blue: "#3b82f6",
  purple: "#a855f7",
  cyan: "#06b6d4",
  green: "#10b981",
  pink: "#ec4899",
  orange: "#f97316",
  yellow: "#eab308",
  red: "#ef4444",
  grey: "#64748b"
};

const closeErrors = new Map(); // groupId -> { retryable, message }
let lastSettingsError = "";

async function refresh() {
  let state;
  try {
    state = await chrome.runtime.sendMessage({ type: "POPUP_GET_STATE" });
  } catch {
    return;
  }
  if (!state) return;

  const badge = document.getElementById("statusBadge");
  const statusText = document.getElementById("statusText");
  badge.classList.remove("on", "paused");

  if (!state.settings?.enabled) {
    badge.classList.add("paused");
    statusText.textContent = "已暂停";
  } else if (state.connected) {
    badge.classList.add("on");
    statusText.textContent = "已连接";
  } else {
    statusText.textContent = "未连接";
  }

  document.getElementById("toggleEnabled").checked = Boolean(state.settings?.enabled);
  document.getElementById("toggleEvaluate").checked = Boolean(state.settings?.evaluateEnabled);
  document.getElementById("toggleFileUpload").checked = Boolean(state.settings?.fileUploadEnabled);
  document.getElementById("toggleAutoOpenMonitor").checked = Boolean(state.settings?.autoOpenMonitor);
  document.getElementById("portLabel").textContent = `本地端口 127.0.0.1:${state.settings?.port || 19222}`;

  const pauseWarn = document.getElementById("pauseWarning");
  if (pauseWarn) {
    if (!state.settings?.enabled && Array.isArray(state.remainingAttached) && state.remainingAttached.length > 0) {
      pauseWarn.style.display = "block";
      pauseWarn.textContent = `仍有 ${state.remainingAttached.length} 个标签页调试器未能立即分离，后台正在重试`;
    } else if (lastSettingsError) {
      pauseWarn.style.display = "block";
      pauseWarn.textContent = lastSettingsError;
    } else {
      pauseWarn.style.display = "none";
      pauseWarn.textContent = "";
    }
  }

  const recCard = document.getElementById("recordingCard");
  const recList = document.getElementById("recordingList");
  if (recCard && recList) {
    while (recList.firstChild) recList.removeChild(recList.firstChild);
    const recs = Array.isArray(state.activeRecordings) ? state.activeRecordings : [];
    if (recs.length === 0) {
      recCard.style.display = "none";
    } else {
      recCard.style.display = "block";
      for (const r of recs) {
        const row = document.createElement("div");
        row.className = "group-item";

        const left = document.createElement("div");
        left.className = "group-left";

        const dot = document.createElement("span");
        dot.className = "rec-dot";

        const title = document.createElement("span");
        title.className = "group-name";
        title.textContent = r.title || `Tab #${r.tabId}`;

        const meta = document.createElement("span");
        meta.className = "group-count";
        const elapsedSec = Math.max(0, Math.round((Date.now() - (r.startedAt || Date.now())) / 1000));
        meta.textContent = `${r.frameCount || 0}帧 · ${elapsedSec}s`;

        left.append(dot, title, meta);

        const btnStop = document.createElement("button");
        btnStop.className = "btn btn-danger";
        btnStop.textContent = "停止录屏";
        btnStop.onclick = async () => {
          btnStop.disabled = true;
          try {
            await chrome.runtime.sendMessage({ type: "POPUP_STOP_RECORDING", tabId: r.tabId });
          } catch {
            // ignore
          }
          void refresh();
        };

        row.append(left, btnStop);
        recList.appendChild(row);
      }
    }
  }

  const list = document.getElementById("groupList");
  while (list.firstChild) list.removeChild(list.firstChild);

  if (!state.groups || state.groups.length === 0) {
    closeErrors.clear();
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "暂无活跃的对话分组";
    list.appendChild(empty);
    return;
  }

  const activeRowKeys = new Set(
    state.groups.map((g) => (g.groupId != null ? `g:${g.groupId}` : `s:${g.sessionId}`))
  );
  for (const rk of closeErrors.keys()) {
    if (!activeRowKeys.has(rk)) closeErrors.delete(rk);
  }

  for (const g of state.groups) {
    const row = document.createElement("div");
    row.className = "group-item";

    const left = document.createElement("div");
    left.className = "group-left";

    const dot = document.createElement("span");
    dot.className = "group-dot";
    dot.style.background = COLOR_HEX[g.color] || COLOR_HEX.blue;

    const name = document.createElement("span");
    name.className = "group-name";
    name.textContent = g.title || "Deck";

    const count = document.createElement("span");
    count.className = "group-count";
    count.textContent = `(${g.tabCount})`;

    left.append(dot, name, count);

    const actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.gap = "4px";

    const btnMonitor = document.createElement("button");
    btnMonitor.className = "btn";
    btnMonitor.textContent = "实况";
    btnMonitor.title = "在独立小窗中实时查看此会话";
    btnMonitor.onclick = async () => {
      await openMonitorFromPopup({
        sid: g.sessionId || null,
        tabId: g.firstTabId ?? null
      });
    };

    const btnFocus = document.createElement("button");
    btnFocus.className = "btn";
    btnFocus.textContent = "查看";
    btnFocus.onclick = async () => {
      await chrome.runtime.sendMessage({
        type: "POPUP_FOCUS_GROUP",
        firstTabId: g.firstTabId,
        windowId: g.windowId
      });
      window.close();
    };

    const rowKey = g.groupId != null ? `g:${g.groupId}` : `s:${g.sessionId}`;
    const errState = closeErrors.get(rowKey);
    const btnClose = document.createElement("button");
    btnClose.className = "btn btn-danger";
    btnClose.textContent = errState ? (errState.retryable ? "重试关闭" : "关闭失败") : "关闭";
    if (errState) {
      btnClose.title = errState.message;
    }
    btnClose.onclick = async () => {
      try {
        const res = await chrome.runtime.sendMessage({
          type: "POPUP_CLOSE_GROUP",
          groupId: g.groupId,
          sessionId: g.sessionId || null
        });
        if (res && res.ok === false) {
          closeErrors.set(rowKey, {
            retryable: Boolean(res.retryable),
            message: res.error || "部分标签未能关闭，请重试"
          });
          void refresh();
          return;
        }
        closeErrors.delete(rowKey);
      } catch (err) {
        closeErrors.set(rowKey, {
          retryable: true,
          message: String(err?.message || err)
        });
      }
      void refresh();
    };

    actions.append(btnMonitor, btnFocus, btnClose);
    row.append(left, actions);
    list.appendChild(row);

    if (errState) {
      const errNote = document.createElement("div");
      errNote.className = "group-error";
      errNote.style.color = "#dc2626";
      errNote.style.fontSize = "11px";
      errNote.style.margin = "2px 0 6px 14px";
      errNote.textContent = `${errState.retryable ? "关闭失败（可重试）" : "关闭失败"}: ${errState.message}`;
      list.appendChild(errNote);
    }
  }
}

document.getElementById("toggleEnabled").addEventListener("change", async (e) => {
  try {
    const res = await chrome.runtime.sendMessage({
      type: "POPUP_SET_SETTINGS",
      patch: { enabled: e.target.checked }
    });
    if (
      res &&
      res.ok === false &&
      res.error &&
      !(Array.isArray(res.remainingAttached) && res.remainingAttached.length > 0)
    ) {
      lastSettingsError = res.error;
    } else {
      lastSettingsError = "";
    }
  } catch (err) {
    lastSettingsError = `保存设置失败: ${err?.message || err}`;
  }
  void refresh();
});

function bindToggleSetting(elId, settingKey) {
  document.getElementById(elId).addEventListener("change", async (e) => {
    try {
      const res = await chrome.runtime.sendMessage({
        type: "POPUP_SET_SETTINGS",
        patch: { [settingKey]: e.target.checked }
      });
      if (res && res.ok === false && res.error) {
        lastSettingsError = res.error;
      } else {
        lastSettingsError = "";
      }
    } catch (err) {
      lastSettingsError = `保存设置失败: ${err?.message || err}`;
    }
    void refresh();
  });
}

bindToggleSetting("toggleEvaluate", "evaluateEnabled");
bindToggleSetting("toggleFileUpload", "fileUploadEnabled");
bindToggleSetting("toggleAutoOpenMonitor", "autoOpenMonitor");

async function openMonitorFromPopup(extra = {}) {
  try {
    const res = await chrome.runtime.sendMessage({ type: "POPUP_OPEN_MONITOR", ...extra });
    if (res && res.ok === false) {
      lastSettingsError = `打开实况小窗失败: ${res.error || "未知错误"}`;
      void refresh();
      return;
    }
    lastSettingsError = "";
    window.close();
  } catch (err) {
    lastSettingsError = `打开实况小窗失败: ${err?.message || err}`;
    void refresh();
  }
}

document.getElementById("btnOpenMonitor").addEventListener("click", async () => {
  await openMonitorFromPopup();
});

document.getElementById("btnReconnect").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "POPUP_RECONNECT" });
  setTimeout(() => void refresh(), 500);
});

setInterval(() => void refresh(), 2000);
void refresh();
