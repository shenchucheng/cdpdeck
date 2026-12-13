import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  TOOLS,
  budgetFor,
  negotiateProtocolVersion,
  validateToolArgs
} from "../server/protocol.mjs";
import { ERROR_CODES } from "../server/errors.mjs";

describe("protocol.mjs validation, negotiation, and budgets", () => {
  it("exposes 8 tools", () => {
    assert.equal(TOOLS.length, 8);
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
    assert.throws(() => validateToolArgs("act", { action: "select_option", sessionId: "s1", ref: "g1e1" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("act", { action: "press_key", sessionId: "s1" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateToolArgs("act", { action: "scroll", sessionId: "s1", direction: "diag" }), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    validateToolArgs("act", { action: "scroll", sessionId: "s1", direction: "down", amount: 300 });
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

  it("computes budgets with inner < outer guarantees", () => {
    assert.equal(budgetFor("wait_for", { timeoutMs: 25000 }), 30000);
    assert.equal(budgetFor("navigate", {}), 30000);
    assert.equal(budgetFor("tab", { action: "open" }), 20000);
    assert.equal(budgetFor("screenshot", {}), 20000);
    assert.equal(budgetFor("snapshot", {}), 15000);
  });
});
