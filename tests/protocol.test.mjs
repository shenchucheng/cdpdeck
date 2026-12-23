import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  TOOLS,
  VALID_BRIDGE_METHODS,
  budgetFor,
  negotiateProtocolVersion,
  validateToolArgs
} from "../server/protocol.mjs";
import { ERROR_CODES } from "../server/errors.mjs";

describe("protocol.mjs validation, negotiation, and budgets", () => {
  it("exposes 9 tools", () => {
    assert.equal(TOOLS.length, 9);
    assert.ok(TOOLS.some((t) => t.name === "record"));
    assert.ok(VALID_BRIDGE_METHODS.has("monitor_open"));
    assert.ok(VALID_BRIDGE_METHODS.has("monitor_close"));
    assert.ok(VALID_BRIDGE_METHODS.has("monitor_status"));
    assert.ok(VALID_BRIDGE_METHODS.has("panel_state"));
    assert.ok(VALID_BRIDGE_METHODS.has("panel_control"));
    assert.ok(VALID_BRIDGE_METHODS.has("panel_input"));
  });

  it("negotiates MCP protocol version", () => {
    assert.equal(negotiateProtocolVersion("2024-11-05"), "2024-11-05");
    assert.equal(negotiateProtocolVersion("2025-03-26"), "2025-03-26");
    assert.equal(negotiateProtocolVersion("2025-06-18"), "2025-06-18");
    assert.equal(negotiateProtocolVersion("1999-01-01"), "2025-06-18");
  });

  it("validates sessionId and tabId", () => {
    assert.throws(() => validateToolArgs("tab", { action: "list", sessionId: "bad id!" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("tab", { action: "list", sessionId: " abc " }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("tab", { action: "list", sessionId: "abc", tabId: 0 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("tab", { action: "list", sessionId: "abc", tabId: 1.5 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("tab", { action: "open", sessionId: "abc", active: "false" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    validateToolArgs("tab", { action: "list", sessionId: "60edd87f-6bfc-4657-9cc2-d9d73bdb2767", tabId: 42 });
  });

  it("validates navigate URLs and returns URL_BLOCKED for restricted schemes", () => {
    assert.throws(
      () => validateToolArgs("navigate", { sessionId: "s1", url: "chrome://settings" }),
      (e) => e.code === ERROR_CODES.URL_BLOCKED
    );
    assert.throws(
      () => validateToolArgs("navigate", { sessionId: "s1", url: "file:///C:/" }),
      (e) => e.code === ERROR_CODES.URL_BLOCKED
    );
    validateToolArgs("navigate", { sessionId: "s1", url: "https://example.com" });
  });

  it("validates act action-specific fields", () => {
    assert.throws(() => validateToolArgs("act", { action: "click", sessionId: "s1" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("act", { action: "type", sessionId: "s1", ref: "g1e1" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    validateToolArgs("act", { action: "type", sessionId: "s1", ref: "g1e1", pressEnter: true });
    validateToolArgs("act", {
      action: "type",
      sessionId: "s1",
      ref: "g1e1",
      text: "secret",
      expectOrigin: "https://example.com:8443",
      redactResult: true
    });
    for (const badOrigin of [
      "",
      "example.com",
      "ftp://example.com",
      "javascript:alert(1)",
      "https://example.com/login",
      "https://example.com/",
      "https://example.com?a=1",
      "https://example.com#hash",
      "https://user:pass@example.com"
    ]) {
      assert.throws(
        () => validateToolArgs("act", { action: "type", sessionId: "s1", ref: "g1e1", text: "x", expectOrigin: badOrigin }),
        (e) => e.code === ERROR_CODES.INVALID_PARAMS,
        `expected INVALID_PARAMS for expectOrigin=${badOrigin}`
      );
    }
    assert.throws(
      () => validateToolArgs("act", { action: "type", sessionId: "s1", ref: "g1e1", text: "x", redactResult: "yes" }),
      (e) => e.code === ERROR_CODES.INVALID_PARAMS
    );
    assert.throws(() => validateToolArgs("act", { action: "select_option", sessionId: "s1", ref: "g1e1" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("act", { action: "press_key", sessionId: "s1" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("act", { action: "scroll", sessionId: "s1", direction: "diag" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    validateToolArgs("act", { action: "scroll", sessionId: "s1", direction: "down", amount: 300 });

    // upload_file validation (Windows & POSIX absolute paths, rejects traversal/relative/UNC/empty)
    validateToolArgs("act", {
      action: "upload_file",
      sessionId: "s1",
      ref: "g1e1",
      files: ["C:\\Users\\demo\\report.csv", "D:/data/sheet.xlsx"]
    });
    validateToolArgs("act", {
      action: "upload_file",
      sessionId: "s1",
      selector: "#file-single",
      files: ["/tmp/sample.csv"]
    });
    assert.throws(
      () => validateToolArgs("act", { action: "upload_file", sessionId: "s1", files: ["/tmp/a.csv"] }),
      (e) => e.code === ERROR_CODES.INVALID_PARAMS
    );
    assert.throws(
      () => validateToolArgs("act", { action: "upload_file", sessionId: "s1", ref: "g1e1", files: [] }),
      (e) => e.code === ERROR_CODES.INVALID_PARAMS
    );
    assert.throws(
      () =>
        validateToolArgs("act", {
          action: "upload_file",
          sessionId: "s1",
          ref: "g1e1",
          files: Array.from({ length: 21 }, (_, i) => `/tmp/f${i}.csv`)
        }),
      (e) => e.code === ERROR_CODES.INVALID_PARAMS
    );
    for (const badPath of [
      "report.csv",
      "./report.csv",
      "C:rel.csv",
      "/tmp/../etc/passwd",
      "C:\\Users\\..\\secret.txt",
      "\\\\server\\share\\a.csv",
      "//server/share/a.csv",
      "/",
      "C:\\",
      "/tmp/bad\u0000.csv"
    ]) {
      assert.throws(
        () => validateToolArgs("act", { action: "upload_file", sessionId: "s1", ref: "g1e1", files: [badPath] }),
        (e) => e.code === ERROR_CODES.INVALID_PARAMS,
        `expected INVALID_PARAMS for ${badPath}`
      );
    }
  });

  it("validates wait_for, snapshot, get_logs, and evaluate", () => {
    assert.throws(() => validateToolArgs("wait_for", { sessionId: "s1" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("wait_for", { sessionId: "s1", text: "ok", timeoutMs: 50 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("wait_for", { sessionId: "s1", text: "ok", timeoutMs: 30000 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("snapshot", { sessionId: "s1", maxElements: 5 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("get_logs", { sessionId: "s1", limit: 200 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("evaluate", { sessionId: "s1", expression: "x".repeat(20001) }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("screenshot", { sessionId: "s1", allowActivate: "false" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("screenshot", { sessionId: "s1", fullPage: "yes" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
  });

  it("validates record parameters and bounds", () => {
    validateToolArgs("record", { action: "start", sessionId: "s1" });
    validateToolArgs("record", {
      action: "start",
      sessionId: "s1",
      format: "frames",
      maxWidth: 1280,
      maxHeight: 720,
      quality: 80,
      everyNthFrame: 2,
      maxDurationSec: 60,
      filename: "demo_run-1"
    });
    validateToolArgs("record", { action: "stop", sessionId: "s1" });
    validateToolArgs("record", { action: "status", sessionId: "s1" });

    assert.throws(() => validateToolArgs("record", { action: "pause", sessionId: "s1" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("record", { action: "start", sessionId: "s1", format: "avi" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("record", { action: "start", sessionId: "s1", maxWidth: 100 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("record", { action: "start", sessionId: "s1", maxHeight: 2000 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("record", { action: "start", sessionId: "s1", quality: 10 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("record", { action: "start", sessionId: "s1", everyNthFrame: 12 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("record", { action: "start", sessionId: "s1", maxDurationSec: 1 }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("record", { action: "start", sessionId: "s1", filename: "../evil" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("record", { action: "start", sessionId: "s1", filename: "a..b" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("record", { action: "start", sessionId: "s1", filename: "dir/file" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
  });

  it("computes budgets with inner < outer guarantees", () => {
    assert.equal(budgetFor("wait_for", { timeoutMs: 25000 }), 30000);
    assert.equal(budgetFor("navigate", {}), 30000);
    assert.equal(budgetFor("tab", { action: "open" }), 20000);
    assert.equal(budgetFor("screenshot", {}), 20000);
    assert.equal(budgetFor("record", { action: "stop" }), 60000);
    assert.equal(budgetFor("record", { action: "start" }), 15000);
    assert.equal(budgetFor("snapshot", {}), 15000);
  });
});
