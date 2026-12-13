import { BridgeError, ERROR_CODES } from "./errors.js";

export const OWNERSHIP_STORAGE_KEY = "cdpdeckOwnership";
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function validateSessionId(sessionId) {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
    throw new BridgeError(
      ERROR_CODES.INVALID_PARAMS,
      "sessionId must match /^[A-Za-z0-9_-]{1,64}$/."
    );
  }
  return sessionId;
}

export function formatGroupTitle(sessionId, customTitle) {
  if (typeof customTitle === "string" && customTitle.trim()) {
    return customTitle.trim().slice(0, 32);
  }
  return `Deck·${String(sessionId).slice(0, 6)}`;
}

export function groupKey(sid, windowId) {
  return `${sid}:${windowId}`;
}

export function createOwnershipStore(storageAdapter) {
  const makeEmptyState = () => ({
    tabs: Object.create(null), // tabIdStr -> { sid, origin: "created"|"attached", windowId, lastUsed }
    groups: Object.create(null), // "sid:windowId" -> groupId
    titles: Object.create(null) // sid -> title
  });
  let state = makeEmptyState();
  let writeQueue = Promise.resolve();
  let writeSeq = 0;
  let loadSeq = 0;
  let storageDirty = false;
  let dirtyFlushTimer = null;

  function cloneState() {
    const next = makeEmptyState();
    Object.assign(next.tabs, state.tabs);
    Object.assign(next.groups, state.groups);
    Object.assign(next.titles, state.titles);
    return next;
  }

  async function persistSnapshot(snapshot) {
    await storageAdapter.set(OWNERSHIP_STORAGE_KEY, {
      tabs: { ...snapshot.tabs },
      groups: { ...snapshot.groups },
      titles: { ...snapshot.titles }
    });
    storageDirty = false;
  }

  function scheduleDirtyFlush(attempt = 0) {
    if (!storageDirty || attempt >= 5) return;
    if (dirtyFlushTimer != null) {
      clearTimeout(dirtyFlushTimer);
      dirtyFlushTimer = null;
    }
    dirtyFlushTimer = setTimeout(() => {
      dirtyFlushTimer = null;
      if (!storageDirty) return;
      void enqueueWrite(async () => {
        if (!storageDirty) return;
        try {
          await persistSnapshot(state);
        } catch {
          storageDirty = true;
          scheduleDirtyFlush(attempt + 1);
        }
      });
    }, Math.min(500 * Math.pow(2, attempt), 5000));
  }

  async function revertStorageToState() {
    try {
      await persistSnapshot(state);
    } catch {
      storageDirty = true;
      scheduleDirtyFlush(0);
    }
  }

  function enqueueWrite(fn) {
    writeSeq++;
    const run = writeQueue.then(fn, fn);
    writeQueue = run.catch(() => {});
    return run;
  }

  async function save() {
    return enqueueWrite(async () => {
      await persistSnapshot(state);
    });
  }

  async function load({ shouldApply } = {}) {
    const myLoad = ++loadSeq;
    const seqBefore = writeSeq;
    const raw = await storageAdapter.get(OWNERSHIP_STORAGE_KEY);
    if (myLoad !== loadSeq || writeSeq !== seqBefore) {
      return state;
    }
    if (typeof shouldApply === "function" && !shouldApply()) {
      return state;
    }
    const next = makeEmptyState();
    if (raw && typeof raw === "object") {
      if (raw.tabs && typeof raw.tabs === "object") Object.assign(next.tabs, raw.tabs);
      if (raw.groups && typeof raw.groups === "object") Object.assign(next.groups, raw.groups);
      if (raw.titles && typeof raw.titles === "object") Object.assign(next.titles, raw.titles);
    }
    state = next;
    return state;
  }

  function getTab(tabId) {
    const key = String(tabId);
    return Object.prototype.hasOwnProperty.call(state.tabs, key) ? state.tabs[key] : null;
  }

  function assertOwned(tabId, sessionId) {
    const sid = validateSessionId(sessionId);
    const entry = getTab(tabId);
    if (!entry || entry.sid !== sid) {
      throw new BridgeError(
        ERROR_CODES.TAB_NOT_OWNED,
        `Tab ${tabId} is not owned by session "${sid}".`
      );
    }
    return entry;
  }

  function isOwnedByOther(tabId, sessionId) {
    const sid = validateSessionId(sessionId);
    const entry = getTab(tabId);
    return Boolean(entry && entry.sid !== sid);
  }

  async function registerTab(
    tabId,
    { sid, origin, windowId, title, pendingPauseCleanup = false, lastUsed, shouldCommit } = {}
  ) {
    const validSid = validateSessionId(sid);
    if (origin !== "created" && origin !== "attached") {
      throw new BridgeError(ERROR_CODES.INTERNAL, `Invalid tab origin: ${origin}`);
    }
    const key = String(tabId);
    return enqueueWrite(async () => {
      if (typeof shouldCommit === "function" && !shouldCommit()) {
        return null;
      }
      const next = cloneState();
      next.tabs[key] = {
        sid: validSid,
        origin,
        windowId,
        lastUsed: typeof lastUsed === "number" ? lastUsed : Date.now(),
        ...(pendingPauseCleanup ? { pendingPauseCleanup: true } : {})
      };
      if (title) {
        next.titles[validSid] = title;
      }
      await persistSnapshot(next);
      if (typeof shouldCommit === "function" && !shouldCommit()) {
        await revertStorageToState();
        return null;
      }
      state = next;
      return state.tabs[key];
    });
  }

  async function touchTab(tabId, windowId, { shouldCommit } = {}) {
    const key = String(tabId);
    return enqueueWrite(async () => {
      const entry = getTab(tabId);
      if (!entry) return null;
      if (typeof shouldCommit === "function" && !shouldCommit()) {
        return null;
      }
      const next = cloneState();
      next.tabs[key] = {
        ...entry,
        lastUsed: Date.now(),
        ...(typeof windowId === "number" ? { windowId } : {})
      };
      await persistSnapshot(next);
      if (typeof shouldCommit === "function" && !shouldCommit()) {
        await revertStorageToState();
        return null;
      }
      state = next;
      return state.tabs[key];
    });
  }

  function getGroupId(sid, windowId) {
    const gk = groupKey(sid, windowId);
    const gid = Object.prototype.hasOwnProperty.call(state.groups, gk) ? state.groups[gk] : undefined;
    return typeof gid === "number" ? gid : null;
  }

  function getSessionIdForGroupId(groupId) {
    if (typeof groupId !== "number") return null;
    for (const [k, gid] of Object.entries(state.groups)) {
      if (gid === groupId) {
        const sep = k.lastIndexOf(":");
        if (sep > 0) return k.slice(0, sep);
      }
    }
    return null;
  }

  function getTitle(sid) {
    const t = Object.prototype.hasOwnProperty.call(state.titles, sid) ? state.titles[sid] : null;
    return typeof t === "string" && t.length > 0 ? t : null;
  }

  async function setGroup(sid, windowId, groupId, title, { shouldCommit } = {}) {
    const gk = groupKey(sid, windowId);
    return enqueueWrite(async () => {
      if (typeof shouldCommit === "function" && !shouldCommit()) {
        return false;
      }
      const next = cloneState();
      next.groups[gk] = groupId;
      if (title) {
        next.titles[sid] = title;
      }
      await persistSnapshot(next);
      if (typeof shouldCommit === "function" && !shouldCommit()) {
        await revertStorageToState();
        return false;
      }
      state = next;
      return true;
    });
  }

  async function restoreGroupState(sid, windowId, { prevGroupId = null, prevTitle = null } = {}) {
    const gk = groupKey(sid, windowId);
    return enqueueWrite(async () => {
      const next = cloneState();
      let changed = false;
      const hadGroup = Object.prototype.hasOwnProperty.call(next.groups, gk);
      const hadTitle = Object.prototype.hasOwnProperty.call(next.titles, sid);

      if (typeof prevGroupId === "number") {
        if (next.groups[gk] !== prevGroupId) {
          next.groups[gk] = prevGroupId;
          changed = true;
        }
      } else if (hadGroup) {
        delete next.groups[gk];
        changed = true;
      }

      if (typeof prevTitle === "string" && prevTitle) {
        if (next.titles[sid] !== prevTitle) {
          next.titles[sid] = prevTitle;
          changed = true;
        }
      } else if (hadTitle) {
        delete next.titles[sid];
        changed = true;
      }

      if (!changed) return;
      await persistSnapshot(next);
      state = next;
    });
  }

  async function removeGroupId(groupId) {
    return enqueueWrite(async () => {
      const next = cloneState();
      let changed = false;
      for (const [k, gid] of Object.entries(next.groups)) {
        if (gid === groupId) {
          delete next.groups[k];
          changed = true;
        }
      }
      if (!changed) return;
      await persistSnapshot(next);
      state = next;
    });
  }

  function pickDefaultTab(sid) {
    const validSid = validateSessionId(sid);
    let bestId = null;
    let bestTs = -1;
    for (const [idStr, entry] of Object.entries(state.tabs)) {
      if (entry.sid === validSid) {
        const ts = typeof entry.lastUsed === "number" ? entry.lastUsed : 0;
        if (ts >= bestTs) {
          bestTs = ts;
          bestId = Number(idStr);
        }
      }
    }
    return bestId;
  }

  function getSessionTabs(sid) {
    const validSid = validateSessionId(sid);
    const out = [];
    for (const [idStr, entry] of Object.entries(state.tabs)) {
      if (entry.sid === validSid) {
        out.push({ tabId: Number(idStr), ...entry });
      }
    }
    return out;
  }

  function getAllOwnedGroupIds() {
    return new Set(Object.values(state.groups).filter((v) => typeof v === "number"));
  }

  async function release(tabId, { markPendingOnRollback = false } = {}) {
    const key = String(tabId);
    return enqueueWrite(async () => {
      const prev = getTab(tabId);
      if (!prev) return null;
      const next = cloneState();
      delete next.tabs[key];
      try {
        await persistSnapshot(next);
      } catch (err) {
        if (markPendingOnRollback && Object.prototype.hasOwnProperty.call(state.tabs, key)) {
          state.tabs[key] = { ...state.tabs[key], pendingPauseCleanup: true };
        }
        throw err;
      }
      state = next;
      return prev;
    });
  }

  async function clearSession(sid) {
    const validSid = validateSessionId(sid);
    return enqueueWrite(async () => {
      const next = cloneState();
      let changed = false;
      for (const [k, entry] of Object.entries(next.tabs)) {
        if (entry.sid === validSid) {
          delete next.tabs[k];
          changed = true;
        }
      }
      const prefix = `${validSid}:`;
      for (const k of Object.keys(next.groups)) {
        if (k.startsWith(prefix)) {
          delete next.groups[k];
          changed = true;
        }
      }
      if (Object.prototype.hasOwnProperty.call(next.titles, validSid)) {
        delete next.titles[validSid];
        changed = true;
      }
      if (!changed) return;
      await persistSnapshot(next);
      state = next;
    });
  }

  async function reconcile(existingTabIds, existingGroupIds, tabInfoMap = null, opts = {}) {
    return enqueueWrite(async () => {
      if (opts?.coldBrowserStart) {
        const hadState =
          Object.keys(state.tabs).length > 0 ||
          Object.keys(state.groups).length > 0 ||
          Object.keys(state.titles).length > 0;
        if (!hadState) return false;
        const empty = makeEmptyState();
        await persistSnapshot(empty);
        state = empty;
        return true;
      }

      const next = cloneState();
      const tabSet = new Set(existingTabIds.map((id) => String(id)));
      const groupSet = new Set(existingGroupIds);
      let changed = false;

      for (const [gk, gid] of Object.entries(next.groups)) {
        if (!groupSet.has(gid)) {
          delete next.groups[gk];
          changed = true;
        }
      }

      for (const [key, entry] of Object.entries(next.tabs)) {
        if (!tabSet.has(key)) {
          delete next.tabs[key];
          changed = true;
          continue;
        }
        if (tabInfoMap && tabInfoMap.has(Number(key))) {
          const info = tabInfoMap.get(Number(key));
          const w = typeof info === "number" ? info : info.windowId;
          const expectedGroupId = next.groups[groupKey(entry.sid, w)];
          if (typeof info === "object" && info.groupId !== undefined && !entry.pendingPauseCleanup) {
            if (
              (expectedGroupId === undefined && opts?.requireGroupMatch) ||
              (expectedGroupId !== undefined && info.groupId !== expectedGroupId)
            ) {
              delete next.tabs[key];
              changed = true;
              continue;
            }
          }
          if (entry.windowId !== w) {
            next.tabs[key] = { ...entry, windowId: w };
            changed = true;
          }
        }
      }

      if (changed) {
        await persistSnapshot(next);
        state = next;
      }
      return changed;
    });
  }

  function markPendingCleanup(tabId) {
    const key = String(tabId);
    if (Object.prototype.hasOwnProperty.call(state.tabs, key) && state.tabs[key]) {
      state.tabs[key] = { ...state.tabs[key], pendingPauseCleanup: true };
    }
  }

  function snapshotState() {
    return {
      tabs: { ...state.tabs },
      groups: { ...state.groups },
      titles: { ...state.titles }
    };
  }

  return {
    load,
    save,
    getTab,
    assertOwned,
    isOwnedByOther,
    registerTab,
    touchTab,
    getGroupId,
    getSessionIdForGroupId,
    getTitle,
    setGroup,
    restoreGroupState,
    removeGroupId,
    pickDefaultTab,
    getSessionTabs,
    getAllOwnedGroupIds,
    release,
    markPendingCleanup,
    clearSession,
    reconcile,
    snapshotState
  };
}
