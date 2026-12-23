import { BridgeError, ERROR_CODES } from "./errors.mjs";

export const SUPPORTED_MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SCROLL_DIRS = new Set(["up", "down", "left", "right"]);
const LOG_TYPES = new Set(["all", "console", "network"]);
const RECORD_FORMATS = new Set(["mp4", "webm", "gif", "frames"]);
const FILENAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function negotiateProtocolVersion(clientVersion) {
  if (typeof clientVersion === "string" && SUPPORTED_MCP_VERSIONS.includes(clientVersion)) {
    return clientVersion;
  }
  return SUPPORTED_MCP_VERSIONS[0];
}

export const TOOLS = [
  {
    name: "tab",
    description:
      "Manage Chrome tabs in this conversation's isolated color-coded Tab Group. Actions: list (tabs in session or all=true with redacted URLs), open (background tab by default), attach (explicitly pull an unowned user tab into this session), close (closes created tab or releases attached tab), close_session (closes created tabs and ungroups/releases attached tabs).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "open", "attach", "close", "close_session"],
          description: "Tab operation to perform."
        },
        sessionId: {
          type: "string",
          description: "Full conversation ID (/^[A-Za-z0-9_-]{1,64}$/)."
        },
        sessionTitle: {
          type: "string",
          description: "Optional human-readable group title (defaults to 'Deck·<first6>')."
        },
        url: { type: "string", description: "http(s) URL to open (for action='open')." },
        active: {
          type: "boolean",
          description: "For action='open': switch Chrome to this tab (default false = background)."
        },
        all: {
          type: "boolean",
          description: "For action='list': list all non-incognito Chrome tabs across groups (URLs redacted)."
        },
        tabId: { type: "integer", minimum: 1, description: "Explicit tabId (for attach/close)." },
        urlContains: { type: "string", description: "For action='attach': match open tab URL substring." },
        titleContains: { type: "string", description: "For action='attach': match open tab title substring." }
      },
      required: ["action", "sessionId"]
    }
  },
  {
    name: "act",
    description:
      "Interact with a tab in the background. click, hover, and press_key dispatch trusted CDP input events; type, select_option, and scroll run atomic page DOM scripts in the target tab (use press_key for trusted keyboard events); upload_file sets local file paths on a (visible or hidden) <input type=\"file\"> via CDP DOM.setFileInputFiles without opening a native file dialog (disabled by default; requires fileUploadEnabled toggle ON in extension popup).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["click", "hover", "type", "press_key", "select_option", "scroll", "upload_file"],
          description: "Interaction to perform."
        },
        sessionId: { type: "string", description: "Full conversation ID." },
        tabId: { type: "integer", minimum: 1, description: "Target tabId (optional if session has a tab)." },
        ref: { type: "string", description: "Element ref from latest snapshot, e.g. 'g1e3'." },
        selector: { type: "string", description: "CSS selector fallback when ref is omitted." },
        text: { type: "string", description: "Text to insert (for action='type')." },
        clear: { type: "boolean", description: "For action='type': clear existing value first." },
        pressEnter: { type: "boolean", description: "For action='type': press Enter after typing." },
        expectOrigin: {
          type: "string",
          description:
            "For action='type': require the target tab's authoritative origin (e.g. 'https://example.com') to match before typing; rejects with ORIGIN_MISMATCH otherwise."
        },
        redactResult: { type: "boolean", description: "For action='type': mark response as redacted secret input." },
        key: {
          type: "string",
          description: "For action='press_key': Enter, Escape, Tab, Backspace, Space, ArrowDown, a, etc."
        },
        modifiers: {
          type: "array",
          items: { type: "string" },
          description: "For action='press_key': Control, Shift, Alt, Meta."
        },
        value: { type: "string", description: "For action='select_option': option value attribute." },
        label: { type: "string", description: "For action='select_option': visible option text." },
        direction: {
          type: "string",
          enum: ["up", "down", "left", "right"],
          description: "For action='scroll'."
        },
        amount: { type: "number", description: "For action='scroll': pixels (default 600)." },
        files: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
          description:
            "For action='upload_file': 1-20 absolute local file paths (Windows e.g. C:\\Users\\...\\file.csv or POSIX /path/to/file.csv)."
        }
      },
      required: ["action", "sessionId"]
    }
  },
  {
    name: "navigate",
    description:
      "Navigate an owned tab in this conversation's group to a new http(s) URL in the background without stealing focus.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Full conversation ID." },
        tabId: {
          type: "integer",
          minimum: 1,
          description: "Target tabId. If omitted, uses the most recently used tab in this session."
        },
        url: { type: "string", description: "Destination http(s) URL." }
      },
      required: ["sessionId", "url"]
    }
  },
  {
    name: "wait_for",
    description:
      "Wait in the background until specific visible text or a CSS selector appears on the page. Provide at least one of text or selector.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Full conversation ID." },
        tabId: { type: "integer", minimum: 1, description: "Target tabId (optional)." },
        text: { type: "string", description: "Visible text substring to wait for." },
        selector: { type: "string", description: "CSS selector to wait for." },
        timeoutMs: {
          type: "integer",
          minimum: 200,
          maximum: 25000,
          description: "Timeout in milliseconds (default 10000, range 200-25000)."
        }
      },
      required: ["sessionId"]
    }
  },
  {
    name: "snapshot",
    description:
      "Inspect a tab's URL, title, visible text preview, and numbered interactive elements (refs like 'g1e1') with sensitive input values redacted.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Full conversation ID." },
        tabId: { type: "integer", minimum: 1, description: "Target tabId (optional if session has a tab)." },
        maxElements: {
          type: "integer",
          minimum: 10,
          maximum: 200,
          description: "Max interactive elements per page (default 60, range 10-200)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Pagination offset into interactive elements (default 0)."
        },
        textLimit: {
          type: "integer",
          minimum: 0,
          maximum: 8000,
          description: "Max visible textPreview chars (default 2000, range 0-8000)."
        }
      },
      required: ["sessionId"]
    }
  },
  {
    name: "screenshot",
    description:
      "Capture a PNG screenshot of a tab in pure background via CDP (5s timeout, returns SCREENSHOT_UNAVAILABLE unless allowActivate=true).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Full conversation ID." },
        tabId: { type: "integer", minimum: 1, description: "Target tabId (optional)." },
        fullPage: { type: "boolean", description: "Capture full scrollable page up to 8000px (default false)." },
        allowActivate: {
          type: "boolean",
          description: "Allow briefly activating an unpainted background tab in its window if pure background capture times out (default false)."
        }
      },
      required: ["sessionId"]
    }
  },
  {
    name: "get_logs",
    description:
      "Retrieve recent browser console logs/exceptions and redacted network requests captured since debugger attachment.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Full conversation ID." },
        tabId: { type: "integer", minimum: 1, description: "Target tabId (optional)." },
        type: { type: "string", enum: ["all", "console", "network"], description: "Log kind (default 'all')." },
        level: { type: "string", description: "Filter console entries by level (e.g. 'error', 'warn', 'exception')." },
        urlContains: { type: "string", description: "Filter network entries by redacted URL substring." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max entries per kind (default 20, max 100)." },
        clear: { type: "boolean", description: "Clear buffered logs after reading." }
      },
      required: ["sessionId"]
    }
  },
  {
    name: "evaluate",
    description:
      "Evaluate a JavaScript expression in an owned tab via CDP Runtime.evaluate (disabled by default; requires evaluateEnabled toggle ON in extension popup).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Full conversation ID." },
        tabId: { type: "integer", minimum: 1, description: "Target tabId (optional)." },
        expression: { type: "string", maxLength: 20000, description: "JavaScript expression to evaluate (<= 20000 chars)." }
      },
      required: ["sessionId", "expression"]
    }
  },
  {
    name: "record",
    description:
      "Record a background tab's visual viewport via CDP Page.startScreencast (video only, no audio). Actions: start (begin capturing frames), stop (finish and save MP4/WebM/GIF or offline HTML frame player), status (check active recording state).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start", "stop", "status"],
          description: "Recording operation to perform."
        },
        sessionId: { type: "string", description: "Full conversation ID." },
        tabId: { type: "integer", minimum: 1, description: "Target tabId (optional if session has a tab)." },
        format: {
          type: "string",
          enum: ["mp4", "webm", "gif", "frames"],
          description: "Output format for action='start' (default 'mp4'; automatically falls back to 'frames' with offline HTML player if ffmpeg is unavailable)."
        },
        maxWidth: {
          type: "integer",
          minimum: 320,
          maximum: 1920,
          description: "Max video frame width in pixels (default 1280, range 320-1920)."
        },
        maxHeight: {
          type: "integer",
          minimum: 240,
          maximum: 1080,
          description: "Max video frame height in pixels (default 720, range 240-1080)."
        },
        quality: {
          type: "integer",
          minimum: 20,
          maximum: 100,
          description: "JPEG screencast quality 20-100 (default 75)."
        },
        everyNthFrame: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "Capture every Nth compositor frame 1-10 (default 1)."
        },
        maxDurationSec: {
          type: "integer",
          minimum: 5,
          maximum: 600,
          description: "Auto-stop safety cap in seconds (default 180, range 5-600)."
        },
        filename: {
          type: "string",
          description: "Optional output base filename matching /^[A-Za-z0-9._-]{1,64}$/ without '..' (saved inside recordings/)."
        }
      },
      required: ["action", "sessionId"]
    }
  }
];

const TAB_ACTION_MAP = Object.freeze({
  list: "list_tabs",
  open: "open_tab",
  attach: "attach_tab",
  close: "close_tab",
  close_session: "close_session"
});

const ACT_ACTION_MAP = Object.freeze({
  click: "click",
  hover: "hover",
  type: "type",
  press_key: "press_key",
  select_option: "select_option",
  scroll: "scroll",
  upload_file: "upload_file"
});

const DIRECT_TOOL_MAP = Object.freeze({
  navigate: "navigate",
  wait_for: "wait_for",
  snapshot: "snapshot",
  screenshot: "screenshot",
  get_logs: "get_logs",
  evaluate: "evaluate"
});

const RECORD_ACTION_MAP = Object.freeze({
  start: "record_start",
  stop: "record_stop",
  status: "record_status"
});

export const VALID_BRIDGE_METHODS = new Set([
  ...Object.values(TAB_ACTION_MAP),
  ...Object.values(ACT_ACTION_MAP),
  ...Object.values(DIRECT_TOOL_MAP),
  ...Object.values(RECORD_ACTION_MAP),
  "monitor_open",
  "monitor_close",
  "monitor_status",
  "panel_state",
  "panel_control",
  "panel_input"
]);

export const VALID_CONTROL_METHODS = new Set(["daemon_status", "daemon_shutdown"]);

export function resolveBridgeMethod(toolName, args) {
  if (toolName === "tab") {
    const act = args?.action;
    return typeof act === "string" && Object.hasOwn(TAB_ACTION_MAP, act) ? TAB_ACTION_MAP[act] : null;
  }
  if (toolName === "act") {
    const act = args?.action;
    return typeof act === "string" && Object.hasOwn(ACT_ACTION_MAP, act) ? ACT_ACTION_MAP[act] : null;
  }
  if (toolName === "record") {
    const act = args?.action;
    return typeof act === "string" && Object.hasOwn(RECORD_ACTION_MAP, act) ? RECORD_ACTION_MAP[act] : null;
  }
  return typeof toolName === "string" && Object.hasOwn(DIRECT_TOOL_MAP, toolName)
    ? DIRECT_TOOL_MAP[toolName]
    : null;
}

function checkHttpUrlOrThrow(rawUrl, { allowBlank = false } = {}) {
  const s = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!s) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "url must be a non-empty string.");
  }
  if (s === "about:blank") {
    if (allowBlank) return;
    throw new BridgeError(ERROR_CODES.URL_BLOCKED, 'URL "about:blank" is blocked for this operation.');
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new BridgeError(ERROR_CODES.URL_BLOCKED, `Invalid or blocked URL: ${s.slice(0, 120)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BridgeError(
      ERROR_CODES.URL_BLOCKED,
      `Protocol "${parsed.protocol}" is blocked; only http: and https: are allowed.`
    );
  }
}

function assertOptionalBool(args, field) {
  if (args[field] !== undefined && typeof args[field] !== "boolean") {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `${field} must be a boolean.`);
  }
}

export function validateExpectOrigin(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "expectOrigin must be a non-empty http(s) origin string.");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Invalid expectOrigin: ${raw.slice(0, 120)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "expectOrigin protocol must be http: or https:.");
  }
  if (raw !== parsed.origin || parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new BridgeError(
      ERROR_CODES.INVALID_PARAMS,
      `expectOrigin must be an exact origin (e.g. 'https://example.com') without path, query, fragment, or trailing slash.`
    );
  }
  return parsed.origin;
}

function assertOptionalString(args, field) {
  if (args[field] !== undefined && typeof args[field] !== "string") {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `${field} must be a string.`);
  }
}

function validateTabId(tabId) {
  if (tabId === undefined) return;
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "tabId must be a positive integer.");
  }
}

function requireRefOrSelector(args, label) {
  const hasRef = typeof args.ref === "string" && args.ref.trim().length > 0;
  const hasSel = typeof args.selector === "string" && args.selector.trim().length > 0;
  if (!hasRef && !hasSel) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `${label} requires either ref or selector.`);
  }
}

export function validateUploadFilePaths(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 20) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "upload_file requires files as an array of 1 to 20 paths.");
  }
  for (const raw of files) {
    if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > 4096) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Each file path must be a non-empty string (<= 4096 chars).");
    }
    if (/[\x00-\x1f]/.test(raw)) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "File path contains invalid control characters.");
    }
    if (/^\\\\/.test(raw) || /^\/\//.test(raw)) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "UNC or network paths are not allowed in upload_file.");
    }
    const isWinAbs = /^[A-Za-z]:[\\/]/.test(raw);
    const isPosixAbs = raw.startsWith("/");
    if (!isWinAbs && !isPosixAbs) {
      throw new BridgeError(
        ERROR_CODES.INVALID_PARAMS,
        `File path must be an absolute local path: ${raw.slice(0, 120)}`
      );
    }
    const rest = isWinAbs ? raw.slice(3) : raw.slice(1);
    const segments = rest.split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `File path must include a file name: ${raw.slice(0, 120)}`);
    }
    if (segments.some((seg) => seg === "..")) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "File path must not contain '..' traversal segments.");
    }
  }
}

export function validateToolArgs(toolName, rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Tool arguments must be an object.");
  }
  const args = rawArgs;
  if (typeof args.sessionId !== "string") {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "sessionId must be a string.");
  }
  const sid = args.sessionId;
  if (!SESSION_ID_RE.test(sid)) {
    throw new BridgeError(
      ERROR_CODES.INVALID_PARAMS,
      "sessionId is required and must match /^[A-Za-z0-9_-]{1,64}$/."
    );
  }
  validateTabId(args.tabId);

  if (toolName === "tab") {
    if (typeof args.action !== "string" || !Object.hasOwn(TAB_ACTION_MAP, args.action)) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Invalid tab action.");
    }
    assertOptionalString(args, "sessionTitle");
    assertOptionalBool(args, "active");
    assertOptionalBool(args, "all");
    assertOptionalString(args, "urlContains");
    assertOptionalString(args, "titleContains");
    if (args.action === "open" && args.url !== undefined && args.url !== "") {
      if (typeof args.url !== "string") {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "url must be a string.");
      }
      checkHttpUrlOrThrow(args.url, { allowBlank: false });
    }
    return;
  }

  if (toolName === "act") {
    if (typeof args.action !== "string" || !Object.hasOwn(ACT_ACTION_MAP, args.action)) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Invalid act action.");
    }
    assertOptionalString(args, "ref");
    assertOptionalString(args, "selector");
    assertOptionalBool(args, "clear");
    assertOptionalBool(args, "pressEnter");
    if (args.action === "click" || args.action === "hover") {
      requireRefOrSelector(args, args.action);
    } else if (args.action === "type") {
      requireRefOrSelector(args, "type");
      if (args.text !== undefined && typeof args.text !== "string") {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "type text must be a string.");
      }
      if (args.expectOrigin !== undefined) {
        validateExpectOrigin(args.expectOrigin);
      }
      assertOptionalBool(args, "redactResult");
      const hasText = typeof args.text === "string" && args.text.length > 0;
      if (!hasText && args.pressEnter !== true) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "type requires non-empty text or pressEnter=true.");
      }
    } else if (args.action === "select_option") {
      requireRefOrSelector(args, "select_option");
      assertOptionalString(args, "value");
      assertOptionalString(args, "label");
      if (args.value === undefined && args.label === undefined) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "select_option requires value or label.");
      }
    } else if (args.action === "press_key") {
      if (typeof args.key !== "string" || !args.key.trim()) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "press_key requires a non-empty key.");
      }
      if (args.modifiers !== undefined) {
        if (!Array.isArray(args.modifiers) || args.modifiers.some((m) => typeof m !== "string")) {
          throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "modifiers must be an array of strings.");
        }
      }
    } else if (args.action === "scroll") {
      if (!SCROLL_DIRS.has(args.direction)) {
        throw new BridgeError(
          ERROR_CODES.INVALID_PARAMS,
          "scroll requires direction in ['up', 'down', 'left', 'right']."
        );
      }
      if (args.amount !== undefined && (typeof args.amount !== "number" || !Number.isFinite(args.amount) || args.amount <= 0)) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "scroll amount must be a positive number.");
      }
    } else if (args.action === "upload_file") {
      requireRefOrSelector(args, "upload_file");
      validateUploadFilePaths(args.files);
    }
    return;
  }

  if (toolName === "navigate") {
    checkHttpUrlOrThrow(args.url, { allowBlank: false });
    return;
  }

  if (toolName === "wait_for") {
    assertOptionalString(args, "text");
    assertOptionalString(args, "selector");
    const hasText = typeof args.text === "string" && args.text.length > 0;
    const hasSel = typeof args.selector === "string" && args.selector.trim().length > 0;
    if (!hasText && !hasSel) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "wait_for requires text or selector.");
    }
    if (args.timeoutMs !== undefined) {
      if (typeof args.timeoutMs !== "number" || !Number.isInteger(args.timeoutMs) || args.timeoutMs < 200 || args.timeoutMs > 25000) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "wait_for timeoutMs must be an integer between 200 and 25000.");
      }
    }
    return;
  }

  if (toolName === "snapshot") {
    if (args.maxElements !== undefined) {
      if (!Number.isInteger(args.maxElements) || args.maxElements < 10 || args.maxElements > 200) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "maxElements must be an integer between 10 and 200.");
      }
    }
    if (args.offset !== undefined) {
      if (!Number.isInteger(args.offset) || args.offset < 0) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "offset must be a non-negative integer.");
      }
    }
    if (args.textLimit !== undefined) {
      if (!Number.isInteger(args.textLimit) || args.textLimit < 0 || args.textLimit > 8000) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "textLimit must be an integer between 0 and 8000.");
      }
    }
    return;
  }

  if (toolName === "screenshot") {
    assertOptionalBool(args, "fullPage");
    assertOptionalBool(args, "allowActivate");
    return;
  }

  if (toolName === "get_logs") {
    assertOptionalString(args, "level");
    assertOptionalString(args, "urlContains");
    assertOptionalBool(args, "clear");
    if (args.type !== undefined && !LOG_TYPES.has(args.type)) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "get_logs type must be 'all', 'console', or 'network'.");
    }
    if (args.limit !== undefined) {
      if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "get_logs limit must be an integer between 1 and 100.");
      }
    }
    return;
  }

  if (toolName === "evaluate") {
    if (typeof args.expression !== "string" || !args.expression.trim()) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "evaluate requires a non-empty expression string.");
    }
    if (args.expression.length > 20000) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "evaluate expression must be <= 20000 characters.");
    }
    return;
  }

  if (toolName === "record") {
    if (typeof args.action !== "string" || !Object.hasOwn(RECORD_ACTION_MAP, args.action)) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Invalid record action.");
    }
    if (args.format !== undefined && !RECORD_FORMATS.has(args.format)) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "record format must be 'mp4', 'webm', 'gif', or 'frames'.");
    }
    const intBounds = [
      ["maxWidth", 320, 1920],
      ["maxHeight", 240, 1080],
      ["quality", 20, 100],
      ["everyNthFrame", 1, 10],
      ["maxDurationSec", 5, 600]
    ];
    for (const [field, min, max] of intBounds) {
      if (args[field] !== undefined) {
        if (!Number.isInteger(args[field]) || args[field] < min || args[field] > max) {
          throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `${field} must be an integer between ${min} and ${max}.`);
        }
      }
    }
    if (args.filename !== undefined) {
      if (
        typeof args.filename !== "string" ||
        !FILENAME_RE.test(args.filename) ||
        args.filename === "." ||
        args.filename === ".." ||
        args.filename.includes("..")
      ) {
        throw new BridgeError(
          ERROR_CODES.INVALID_PARAMS,
          "filename must match /^[A-Za-z0-9._-]{1,64}$/ without '..'."
        );
      }
    }
    return;
  }

  throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Unknown tool.");
}

export function budgetFor(toolName, args) {
  if (toolName === "wait_for") {
    const t = Math.min(Math.max(Number(args?.timeoutMs) || 10000, 200), 25000);
    return t + 5000;
  }
  if (toolName === "navigate") return 30000;
  if (toolName === "tab" && args?.action === "open") return 20000;
  if (toolName === "screenshot") return 20000;
  if (toolName === "record" && args?.action === "stop") return 60000;
  return 15000;
}
