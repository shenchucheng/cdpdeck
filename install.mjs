#!/usr/bin/env node
/**
 * CDPDeck cross-platform installer
 * Supports: macOS, native Linux, native Windows, and WSL -> Windows Chrome.
 *
 * Usage:
 *   node install.mjs [--target cdpdeck] [--port 19222] [--node <path>] [--json] [--native]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_DIR = __dirname;

function parseArgs(argv) {
  const opts = {
    target: process.env.CDPDECK_TARGET_NAME || "cdpdeck",
    port: Number(process.env.CDPDECK_PORT || 19222),
    nodeBin: process.env.CDPDECK_NODE || "",
    json: false,
    native: false,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--native") opts.native = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--target" && i + 1 < argv.length) opts.target = argv[++i];
    else if (a === "--port" && i + 1 < argv.length) opts.port = Number(argv[++i]);
    else if (a === "--node" && i + 1 < argv.length) opts.nodeBin = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function validateOptions(opts) {
  if (
    !opts.target ||
    opts.target === "." ||
    opts.target === ".." ||
    opts.target.includes("..") ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts.target)
  ) {
    throw new Error(`Invalid target name '${opts.target}'.`);
  }
  if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535) {
    throw new Error(`Invalid port '${opts.port}' (expected integer 1024..65535).`);
  }
}

function isWslWithWindowsInterop() {
  if (process.platform !== "linux") return false;
  if (!fs.existsSync("/mnt/c/Windows/System32/cmd.exe")) return false;
  try {
    execFileSync("wslpath", ["-u", "C:\\"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function checkNodeVersion(nodeBin) {
  const out = execFileSync(nodeBin, ["-v"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const major = Number(out.replace(/^v/, "").split(".")[0]);
  if (!Number.isFinite(major) || major < 22) {
    throw new Error(`Node.js >= 22 is required (found '${out}' at ${nodeBin}).`);
  }
  return out;
}

function hardenWindowsDacl(filePath) {
  const psScript = `
    $ErrorActionPreference = "Stop"
    $p = $env:CDPDECK_ACL_PATH
    if (-not $p) { throw "Missing CDPDECK_ACL_PATH" }
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $rights = [System.Security.AccessControl.FileSystemRights]::Read -bor [System.Security.AccessControl.FileSystemRights]::Write -bor [System.Security.AccessControl.FileSystemRights]::Delete
    $fs = New-Object System.Security.AccessControl.FileSecurity
    $fs.SetAccessRuleProtection($true, $false)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, $rights, [System.Security.AccessControl.AccessControlType]::Allow)
    $fs.SetAccessRule($rule)
    [System.IO.File]::SetAccessControl($p, $fs)

    $check = (Get-Item -LiteralPath $p).GetAccessControl("Access")
    $rules = @($check.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    $syncBit = [System.Security.AccessControl.FileSystemRights]::Synchronize
    if (
      $check.AreAccessRulesProtected -ne $true -or
      $rules.Count -ne 1 -or
      $rules[0].IdentityReference -ne $sid -or
      $rules[0].AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
      (($rules[0].FileSystemRights -band (-bnot $syncBit)) -ne $rights)
    ) {
      Write-Error "Unexpected ACL entries on $p"
      exit 1
    }
  `;
  execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
    env: { ...process.env, CDPDECK_ACL_PATH: filePath },
    stdio: ["ignore", "ignore", "pipe"]
  });
}

function hardenFilePermissions(filePath) {
  if (process.platform === "win32") {
    hardenWindowsDacl(filePath);
    return;
  }
  fs.chmodSync(filePath, 0o600);
  const mode = fs.statSync(filePath).mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`Expected mode 0600 on ${filePath}, got ${mode.toString(8)}.`);
  }
}

function installViaWsl(opts) {
  const env = {
    ...process.env,
    CDPDECK_TARGET_NAME: opts.target,
    CDPDECK_PORT: String(opts.port)
  };
  if (opts.nodeBin) env.CDPDECK_NODE = opts.nodeBin;

  const stdout = execFileSync("bash", [path.join(SCRIPT_DIR, "install.sh")], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"]
  });

  const mcpConfigPath = path.join(SCRIPT_DIR, "mcp_config.json");
  const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  const extId = execFileSync(process.execPath, [path.join(SCRIPT_DIR, "tools", "ext-id.mjs"), path.join(SCRIPT_DIR, "extension", "manifest.json")], {
    encoding: "utf8"
  }).trim();
  const pluginVersion = JSON.parse(fs.readFileSync(path.join(SCRIPT_DIR, "plugin.json"), "utf8")).version || "0.2.0";
  const serverEntry = mcpConfig.mcpServers.browser.args[0];
  const targetDir = serverEntry.replace(/\\server\\index\.mjs$/i, "");
  const extensionDir = `${targetDir}\\extension`;

  if (opts.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          platform: "wsl",
          version: pluginVersion,
          targetDir,
          extensionDir,
          serverEntry,
          port: opts.port,
          extensionId: extId,
          mcpConfigPath,
          mcpServer: mcpConfig.mcpServers.browser
        },
        null,
        2
      ) + "\n"
    );
  } else {
    process.stdout.write(stdout);
  }
}

function installNative(opts) {
  const nodeBin = opts.nodeBin || process.execPath;
  const nodeVer = checkNodeVersion(nodeBin);
  const homeDir = os.homedir();
  const targetDir = path.join(homeDir, opts.target);
  const resolvedHome = path.resolve(homeDir);
  const resolvedTarget = path.resolve(targetDir);
  if (path.dirname(resolvedTarget) !== resolvedHome) {
    throw new Error(`Resolved target '${resolvedTarget}' escapes home directory '${resolvedHome}'.`);
  }

  fs.mkdirSync(targetDir, { recursive: true });

  // Validate or generate 64-hex pairing token with strict current-user permissions
  const tokenFile = path.join(targetDir, "token");
  let token;
  if (fs.existsSync(tokenFile)) {
    const existing = fs.readFileSync(tokenFile, "utf8").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(existing)) {
      throw new Error(`Existing token at ${tokenFile} is malformed (expected 64 hex chars).`);
    }
    hardenFilePermissions(tokenFile);
    token = existing.toLowerCase();
  } else {
    const tmpToken = path.join(targetDir, `.token.tmp.${crypto.randomBytes(6).toString("hex")}`);
    try {
      fs.writeFileSync(tmpToken, "", { mode: 0o600 });
      hardenFilePermissions(tmpToken);
      token = crypto.randomBytes(32).toString("hex");
      fs.writeFileSync(tmpToken, `${token}\n`, "utf8");
      hardenFilePermissions(tmpToken);
      fs.renameSync(tmpToken, tokenFile);
    } catch (err) {
      try {
        fs.rmSync(tmpToken, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  const extId = execFileSync(
    process.execPath,
    [path.join(SCRIPT_DIR, "tools", "ext-id.mjs"), path.join(SCRIPT_DIR, "extension", "manifest.json")],
    { encoding: "utf8" }
  ).trim();
  const pluginVersion = JSON.parse(fs.readFileSync(path.join(SCRIPT_DIR, "plugin.json"), "utf8")).version || "0.2.0";

  // Stage extension/ and server/
  const stageDir = fs.mkdtempSync(path.join(targetDir, ".stage-"));
  const extLive = path.join(targetDir, "extension");
  const srvLive = path.join(targetDir, "server");
  const extOld = path.join(targetDir, "extension.old");
  const srvOld = path.join(targetDir, "server.old");
  let movedExt = false;
  let movedSrv = false;
  let placedExt = false;
  let placedSrv = false;

  try {
    fs.cpSync(path.join(SCRIPT_DIR, "extension"), path.join(stageDir, "extension"), { recursive: true });
    fs.cpSync(path.join(SCRIPT_DIR, "server"), path.join(stageDir, "server"), { recursive: true });

    const stageBridgeCfg = path.join(stageDir, "extension", "bridge-config.js");
    fs.rmSync(stageBridgeCfg, { force: true });
    fs.writeFileSync(stageBridgeCfg, "", { mode: 0o600 });
    hardenFilePermissions(stageBridgeCfg);

    fs.writeFileSync(
      path.join(stageDir, "server", "config.json"),
      JSON.stringify({ port: opts.port, allowedExtensionIds: [extId], version: pluginVersion, tokenFile: "../token" }, null, 2) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      stageBridgeCfg,
      `// Auto-generated by install.mjs\nexport const BRIDGE_CONFIG = {\n  port: ${opts.port},\n  token: ${JSON.stringify(token)}\n};\n`,
      "utf8"
    );
    hardenFilePermissions(stageBridgeCfg);

    // Recover interrupted .old backups
    for (const [live, old] of [
      [extLive, extOld],
      [srvLive, srvOld]
    ]) {
      if (fs.existsSync(old)) {
        if (!fs.existsSync(live)) fs.renameSync(old, live);
        else throw new Error(`Both ${live} and ${old} exist from an interrupted install. Resolve manually first.`);
      }
    }

    if (fs.existsSync(extLive)) {
      fs.renameSync(extLive, extOld);
      movedExt = true;
    }
    if (fs.existsSync(srvLive)) {
      fs.renameSync(srvLive, srvOld);
      movedSrv = true;
    }
    fs.renameSync(path.join(stageDir, "extension"), extLive);
    placedExt = true;
    fs.renameSync(path.join(stageDir, "server"), srvLive);
    placedSrv = true;
    hardenFilePermissions(path.join(extLive, "bridge-config.js"));

    const serverEntry = path.join(srvLive, "index.mjs");
    const mcpServer = { command: nodeBin, args: [serverEntry] };
    const mcpConfigPath = path.join(SCRIPT_DIR, "mcp_config.json");
    const tmpMcp = path.join(SCRIPT_DIR, `.mcp_config.json.tmp.${crypto.randomBytes(6).toString("hex")}`);
    fs.writeFileSync(tmpMcp, JSON.stringify({ mcpServers: { browser: mcpServer } }, null, 2) + "\n", "utf8");
    fs.renameSync(tmpMcp, mcpConfigPath);

    fs.rmSync(extOld, { recursive: true, force: true });
    fs.rmSync(srvOld, { recursive: true, force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });

    const platformName = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
    if (opts.json) {
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            platform: platformName,
            version: pluginVersion,
            targetDir,
            extensionDir: extLive,
            serverEntry,
            port: opts.port,
            extensionId: extId,
            mcpConfigPath,
            mcpServer
          },
          null,
          2
        ) + "\n"
      );
    } else {
      console.log(`Installed CDPDeck v${pluginVersion} (${nodeVer}, ${platformName})!`);
      console.log(`  Target dir:    ${targetDir}`);
      console.log(`  Bridge port:   127.0.0.1:${opts.port}`);
      console.log(`  Extension ID:  ${extId}`);
      console.log("  1. Open Chrome -> chrome://extensions/ -> Enable Developer mode -> Load unpacked:");
      console.log(`     ${extLive}`);
      console.log("  2. Generated plugin MCP config:");
      console.log(`     ${mcpConfigPath}`);
      console.log("  3. Restart your MCP client to activate.");
    }
  } catch (err) {
    // Best-effort rollback
    if (placedExt) fs.rmSync(extLive, { recursive: true, force: true });
    if (movedExt && fs.existsSync(extOld) && !fs.existsSync(extLive)) fs.renameSync(extOld, extLive);
    if (placedSrv) fs.rmSync(srvLive, { recursive: true, force: true });
    if (movedSrv && fs.existsSync(srvOld) && !fs.existsSync(srvLive)) fs.renameSync(srvOld, srvLive);
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "CDPDeck Cross-Platform Installer (macOS / Linux / Windows / WSL)",
        "",
        "Usage:",
        "  node install.mjs [options]",
        "",
        "Options:",
        "  --target <name>   Deployment folder under home/USERPROFILE (default: cdpdeck)",
        "  --port <port>     Local WebSocket bridge port (default: 19222)",
        "  --node <path>     Override Node.js executable path",
        "  --native          Force native Linux install even when running inside WSL",
        "  --json            Print machine-readable JSON result (for AI agents)",
        "  -h, --help        Show this help"
      ].join("\n")
    );
    return;
  }
  validateOptions(opts);
  if (!opts.native && isWslWithWindowsInterop()) {
    installViaWsl(opts);
  } else {
    installNative(opts);
  }
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err?.message || err}`);
  process.exit(1);
}
