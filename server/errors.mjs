export const ERROR_CODES = Object.freeze({
  INVALID_PARAMS: "INVALID_PARAMS",
  UNAUTHORIZED: "UNAUTHORIZED",
  PORT_CONFLICT: "PORT_CONFLICT",
  PROTOCOL_MISMATCH: "PROTOCOL_MISMATCH",
  EXTENSION_DISCONNECTED: "EXTENSION_DISCONNECTED",
  PEER_NOT_READY: "PEER_NOT_READY",
  PAUSED: "PAUSED",
  TAB_NOT_OWNED: "TAB_NOT_OWNED",
  NO_SESSION_TAB: "NO_SESSION_TAB",
  TAB_GONE: "TAB_GONE",
  URL_BLOCKED: "URL_BLOCKED",
  ORIGIN_MISMATCH: "ORIGIN_MISMATCH",
  EVALUATE_DISABLED: "EVALUATE_DISABLED",
  FILE_UPLOAD_DISABLED: "FILE_UPLOAD_DISABLED",
  DEBUGGER_BUSY: "DEBUGGER_BUSY",
  ELEMENT_NOT_FOUND: "ELEMENT_NOT_FOUND",
  STALE_REF: "STALE_REF",
  OCCLUDED: "OCCLUDED",
  LOAD_TIMEOUT: "LOAD_TIMEOUT",
  TIMEOUT: "TIMEOUT",
  CANCELLED: "CANCELLED",
  SCREENSHOT_UNAVAILABLE: "SCREENSHOT_UNAVAILABLE",
  ALREADY_RECORDING: "ALREADY_RECORDING",
  NOT_RECORDING: "NOT_RECORDING",
  TOO_MANY_REQUESTS: "TOO_MANY_REQUESTS",
  INTERNAL: "INTERNAL"
});

export const RETRYABLE_CODES = new Set([
  ERROR_CODES.EXTENSION_DISCONNECTED,
  ERROR_CODES.PEER_NOT_READY,
  ERROR_CODES.LOAD_TIMEOUT,
  ERROR_CODES.TIMEOUT,
  ERROR_CODES.SCREENSHOT_UNAVAILABLE,
  ERROR_CODES.TOO_MANY_REQUESTS,
  ERROR_CODES.DEBUGGER_BUSY
]);

export function isRetryableCode(code) {
  return RETRYABLE_CODES.has(code);
}

export class BridgeError extends Error {
  constructor(code, message, retryable = isRetryableCode(code)) {
    super(String(message || code));
    this.name = "BridgeError";
    this.code = ERROR_CODES[code] || code || ERROR_CODES.INTERNAL;
    this.retryable = Boolean(retryable);
  }
}

export function toErrorPayload(err, fallbackCode = ERROR_CODES.INTERNAL) {
  if (err && typeof err === "object" && typeof err.code === "string" && ERROR_CODES[err.code]) {
    return {
      code: err.code,
      message: String(err.message || err.code),
      retryable: typeof err.retryable === "boolean" ? err.retryable : isRetryableCode(err.code)
    };
  }
  const code = ERROR_CODES[fallbackCode] || ERROR_CODES.INTERNAL;
  return {
    code,
    message: String(err?.message || err || code),
    retryable: isRetryableCode(code)
  };
}
