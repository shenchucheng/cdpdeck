import { BridgeError, ERROR_CODES } from "./errors.js";

export function assertAllowedUrl(url, { allowBlank = false } = {}) {
  const raw = typeof url === "string" ? url.trim() : "";
  if (!raw) {
    throw new BridgeError(ERROR_CODES.URL_BLOCKED, "Empty URL is blocked.");
  }
  if (raw === "about:blank") {
    if (allowBlank) return "about:blank";
    throw new BridgeError(ERROR_CODES.URL_BLOCKED, 'URL "about:blank" is blocked for this operation.');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new BridgeError(ERROR_CODES.URL_BLOCKED, `Invalid or blocked URL: ${raw.slice(0, 120)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BridgeError(
      ERROR_CODES.URL_BLOCKED,
      `Protocol "${parsed.protocol}" is blocked; only http: and https: are allowed.`
    );
  }
  return parsed.href;
}

export function assertTabAllowed(tab, { allowBlank = false } = {}) {
  if (!tab) {
    throw new BridgeError(ERROR_CODES.TAB_GONE, "Target tab no longer exists.");
  }
  if (tab.incognito) {
    throw new BridgeError(ERROR_CODES.URL_BLOCKED, "Incognito tabs are blocked.");
  }
  const effectiveUrl = tab.url || tab.pendingUrl || "";
  if (effectiveUrl === "" && allowBlank) {
    return "";
  }
  return assertAllowedUrl(effectiveUrl, { allowBlank });
}

export function redactUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return "";
  if (rawUrl === "about:blank") return "about:blank";
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "<redacted-url>";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `${parsed.protocol}<redacted>`;
  }
  return `${parsed.origin}${parsed.pathname}${parsed.search ? "?<redacted>" : ""}`;
}
