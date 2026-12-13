import fs from "node:fs";
import path from "node:path";

const DEFAULT_MAX_BYTES = 1024 * 1024; // 1 MiB
const MAX_LOG_FILES = 5;

function sanitizeToken(val, maxLen = 64) {
  return String(val ?? "-")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, maxLen);
}

export function createLogger({ logDir, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const dir = logDir || process.env.CDPDECK_LOG_DIR;
  const filePath = dir ? path.join(dir, `cdpdeck-${process.pid}.log`) : null;

  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      pruneOldLogs(dir, MAX_LOG_FILES - 1);
    } catch {
      // ignore
    }
  }

  function pruneOldLogs(targetDir, keepCount) {
    try {
      const entries = fs
        .readdirSync(targetDir)
        .filter((name) => /^cdpdeck-.*\.log/.test(name))
        .map((name) => {
          const full = path.join(targetDir, name);
          try {
            return { full, mtimeMs: fs.statSync(full).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const old of entries.slice(keepCount)) {
        try {
          fs.unlinkSync(old.full);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  function writeLine(line) {
    const clean = sanitizeToken(line, 512) + "\n";
    process.stderr.write(`[cdpdeck] ${clean}`);
    if (!filePath) return;
    try {
      const fullLine = `${new Date().toISOString()} [pid:${process.pid}] ${clean}`;
      const lineBytes = Buffer.byteLength(fullLine, "utf8");
      if (fs.existsSync(filePath) && fs.statSync(filePath).size + lineBytes > maxBytes) {
        try {
          fs.renameSync(filePath, `${filePath}.1`);
        } catch {
          // ignore
        }
      }
      fs.appendFileSync(filePath, fullLine);
    } catch {
      // ignore
    }
  }

  function info(message) {
    writeLine(message);
  }

  function event({ reqId = "-", role = "-", method = "-", durationMs = null, code = "OK" }) {
    const dur = durationMs != null ? `${durationMs}ms` : "-";
    writeLine(
      `req=${sanitizeToken(reqId, 48)} role=${sanitizeToken(role, 24)} method=${sanitizeToken(method, 40)} dur=${dur} code=${sanitizeToken(code, 32)}`
    );
  }

  return { info, event, filePath };
}
