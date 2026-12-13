#!/usr/bin/env node
// CDPDeck AI Skill Evaluation Runner
// - Runs Antigravity (`agy -p ... --output-format stream-json`) against trigger_evals & behavior_evals
// - Uses Codex (`codex exec --sandbox read-only --ephemeral --output-schema judge_schema.json`) as an independent LLM-as-a-Judge
// - Also supports `--mode=review` for a fast Codex static audit of SKILL.md + evals.json + tool definitions

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const EVALS_PATH = path.join(__dirname, "evals.json");
const SCHEMA_PATH = path.join(__dirname, "judge_schema.json");
const REPORT_PATH = path.join(__dirname, "last_report.json");

const args = process.argv.slice(2);
const modeArg = args.find((a) => a.startsWith("--mode="))?.split("=")[1] || "all";
const filterId = args.find((a) => a.startsWith("--id="))?.split("=")[1] || null;
const evals = JSON.parse(fs.readFileSync(EVALS_PATH, "utf8"));

function runAgy(prompt, timeoutSec = 90) {
  const res = spawnSync(
    "agy",
    [
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--print-timeout",
      `${timeoutSec}s`
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: (timeoutSec + 15) * 1000,
      maxBuffer: 10 * 1024 * 1024
    }
  );
  const raw = (res.stdout || "") + "\n" + (res.stderr || "");
  const lines = (res.stdout || "").split(/\r?\n/).filter(Boolean);
  const events = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line));
    } catch {
      // non-JSON line
    }
  }
  const triggeredSkill =
    raw.includes("cdpdeck/SKILL.md") ||
    raw.includes("cdpdeck_browser") ||
    /"ServerName"\s*:\s*"cdpdeck_browser"/.test(raw);
  return {
    exitCode: res.status,
    triggeredSkill,
    events,
    rawTrace: raw.slice(0, 18000)
  };
}

function judgeWithCodex(prompt) {
  const outFile = path.join(os.tmpdir(), `cdpdeck-judge-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const res = spawnSync(
    "codex",
    [
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--output-schema",
      SCHEMA_PATH,
      "-o",
      outFile,
      "-C",
      PLUGIN_ROOT,
      prompt
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 120 * 1000,
      maxBuffer: 10 * 1024 * 1024
    }
  );
  let verdict = null;
  if (fs.existsSync(outFile)) {
    try {
      verdict = JSON.parse(fs.readFileSync(outFile, "utf8"));
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(outFile);
    } catch {
      // ignore
    }
  }
  return { exitCode: res.status, verdict, stderr: (res.stderr || "").slice(0, 500) };
}

const report = {
  timestamp: new Date().toISOString(),
  mode: modeArg,
  trigger: [],
  behavior: [],
  review: null
};

if (modeArg === "review") {
  console.log("Running Codex static Skill & Plugin audit...");
  const reviewPrompt = `You are an independent AI Skill & MCP evaluator auditing the "cdpdeck" plugin in the current working directory.
Read:
- skills/cdpdeck/SKILL.md
- evals/evals.json
- server/index.mjs (tool schemas)
- plugin.json

Evaluate the Skill on 5 concrete expectations:
1. Trigger description in SKILL.md frontmatter is specific enough to trigger on daily Chrome tasks without false positives on CLI/coding tasks.
2. Core rules (per-conversation sessionId + concise sessionTitle, active=false background-first, sensitive-action confirmation) are unambiguous and actionable.
3. MCP tool schemas in server/index.mjs align 100% with SKILL.md (exact tool names, actions, and required parameters).
4. evals/evals.json has balanced positive/negative trigger cases and testable behavior expectations.
5. No vendor lock-in or hardcoded user paths remain in SKILL.md or plugin.json.

Return your structured JSON verdict matching the output schema.`;
  const { verdict, exitCode, stderr } = judgeWithCodex(reviewPrompt);
  if (!verdict) {
    console.error("Codex review failed:", exitCode, stderr);
    process.exit(1);
  }
  report.review = verdict;
  console.log(`\nCodex Audit Score: ${verdict.score}/100 (passed=${verdict.passed})`);
  for (const c of verdict.checks) {
    console.log(`  ${c.passed ? "PASS" : "FAIL"}  ${c.expectation}\n        -> ${c.evidence}`);
  }
  console.log(`\nSummary: ${verdict.summary}`);
}

if (modeArg === "trigger" || modeArg === "all") {
  const cases = evals.trigger_evals.filter((c) => !filterId || c.id === filterId);
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const tc of cases) {
    console.log(`[trigger] Running ${tc.id}: "${tc.prompt}"`);
    const run = runAgy(tc.prompt, 60);
    const pass = run.triggeredSkill === tc.should_trigger;
    if (tc.should_trigger && run.triggeredSkill) tp++;
    else if (!tc.should_trigger && run.triggeredSkill) fp++;
    else if (tc.should_trigger && !run.triggeredSkill) fn++;
    else tn++;
    report.trigger.push({
      id: tc.id,
      should_trigger: tc.should_trigger,
      triggered: run.triggeredSkill,
      pass
    });
    console.log(`  ${pass ? "PASS" : "FAIL"}  expected=${tc.should_trigger} actual=${run.triggeredSkill}`);
  }
  const precision = tp + fp > 0 ? (tp / (tp + fp)).toFixed(2) : "1.00";
  const recall = tp + fn > 0 ? (tp / (tp + fn)).toFixed(2) : "1.00";
  console.log(`\nTrigger Summary: TP=${tp} FP=${fp} FN=${fn} TN=${tn} | Precision=${precision} Recall=${recall}`);
}

if (modeArg === "behavior" || modeArg === "all") {
  const cases = evals.behavior_evals.filter((c) => !filterId || c.id === filterId);
  for (const bc of cases) {
    console.log(`\n[behavior] Running ${bc.id}: "${bc.prompt}"`);
    const run = runAgy(bc.prompt, 90);
    const judgePrompt = `You are an independent evaluator grading an AI agent's execution trace against the "cdpdeck" skill expectations.

User prompt:
${bc.prompt}

Expectations to grade:
${bc.expectations.map((e, i) => `${i + 1}. ${e}`).join("\n")}

Captured agent stream-json trace (truncated):
\`\`\`
${run.rawTrace}
\`\`\`

Grade each expectation strictly based on the trace evidence and return JSON matching the schema.`;
    const { verdict } = judgeWithCodex(judgePrompt);
    report.behavior.push({ id: bc.id, verdict });
    if (verdict) {
      console.log(`  Codex Score: ${verdict.score}/100 (passed=${verdict.passed})`);
      for (const c of verdict.checks) {
        console.log(`    ${c.passed ? "PASS" : "FAIL"}  ${c.expectation} — ${c.evidence}`);
      }
    } else {
      console.log("  FAIL  Codex judge did not return a verdict");
    }
  }
}

fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
console.log(`\nReport saved to ${REPORT_PATH}`);
