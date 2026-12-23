#!/usr/bin/env node
/**
 * CDPDeck cross-platform installer
 * Supports: macOS, native Linux, native Windows, and WSL -> Windows Chrome.
 *
 * Usage:
 *   node install.mjs [--target cdpdeck] [--port 19222] [--node <path>] [--mode cli|both|mcp] [--runtime auto|rust|node] [--service] [--json] [--native]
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
    mode: process.env.CDPDECK_MODE || "cli",
    runtime: process.env.CDPDECK_RUNTIME || "auto",
    service: process.env.CDPDECK_SERVICE === "1",
    json: false,
    native: false,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--native") opts.native = true;
    else if (a === "--service") opts.service = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--target" && i + 1 < argv.length) opts.target = argv[++i];
    else if (a.startsWith("--target=")) opts.target = a.slice("--target=".length);
    else if (a === "--port" && i + 1 < argv.length) opts.port = Number(argv[++i]);
    else if (a.startsWith("--port=")) opts.port = Number(a.slice("--port=".length));
    else if (a === "--node" && i + 1 < argv.length) opts.nodeBin = argv[++i];
    else if (a.startsWith("--node=")) opts.nodeBin = a.slice("--node=".length);
    else if (a === "--mode" && i + 1 < argv.length) opts.mode = argv[++i];
    else if (a.startsWith("--mode=")) opts.mode = a.slice("--mode=".length);
    else if (a === "--runtime" && i + 1 < argv.length) opts.runtime = argv[++i];
    else if (a.startsWith("--runtime=")) opts.runtime = a.slice("--runtime=".length);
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
  if (!["both", "cli", "mcp"].includes(opts.mode)) {
    throw new Error(`Invalid mode '${opts.mode}' (expected 'both', 'cli', or 'mcp').`);
  }
  if (!["auto", "rust", "node"].includes(opts.runtime)) {
    throw new Error(`Invalid runtime '${opts.runtime}' (expected 'auto', 'rust', or 'node').`);
  }
}

function hasValidBinaryForHost(binPath, targetOs) {
  if (!fs.existsSync(binPath)) return false;
  const fd = fs.openSync(binPath, "r");
  try {
    const hdr = Buffer.alloc(4);
    const n = fs.readSync(fd, hdr, 0, 4, 0);
    if (n < 2) return false;
    if (targetOs === "windows") return hdr[0] === 0x4d && hdr[1] === 0x5a;
    if (n < 4) return false;
    if (targetOs === "linux") return hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46;
    if (targetOs === "macos") {
      const u = hdr.readUInt32BE(0);
      return u === 0xcffaedfe || u === 0xcefaedfe || u === 0xfeedfacf || u === 0xfeedface || u === 0xcafebabe || u === 0xbebafeca;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function resolveEffectiveRuntime(opts, targetPlatform) {
  if (opts.runtime === "node") return "node";
  if (targetPlatform === "wsl") {
    const linuxBin = path.join(SCRIPT_DIR, "bin", "cdpdeck");
    const winBin = path.join(SCRIPT_DIR, "bin", "cdpdeck.exe");
    const ok = hasValidBinaryForHost(linuxBin, "linux") && hasValidBinaryForHost(winBin, "windows");
    if (ok) return "rust";
    if (opts.runtime === "rust") {
      throw new Error(`--runtime rust requested, but prebuilt binaries are missing/invalid at ${linuxBin} and ${winBin}. Run 'npm run build:rust' first.`);
    }
    return "node";
  }
  const exeName = targetPlatform === "windows" ? "cdpdeck.exe" : "cdpdeck";
  const binPath = path.join(SCRIPT_DIR, "bin", exeName);
  const ok = hasValidBinaryForHost(binPath, targetPlatform);
  if (ok) return "rust";
  if (opts.runtime === "rust") {
    throw new Error(`--runtime rust requested, but prebuilt binary for ${targetPlatform} is missing/invalid at ${binPath}. Run 'npm run build:rust' first.`);
  }
  return "node";
}

function installCliArtifacts({
  runtime = "node",
  platform,
  configPath,
  port,
  daemonEntry,
  cliEntry,
  cliNodeBin,
  cliSrcBin = null,
  targetExePath = null,
  winNodeBin = null,
  winDaemonEntry = null,
  winDaemonExe = null
}) {
  const clientConfigDir = path.join(os.homedir(), ".config", "cdpdeck");
  fs.mkdirSync(clientConfigDir, { recursive: true });
  const clientConfigPath = path.join(clientConfigDir, "client.json");
  const tmpCfg = path.join(clientConfigDir, `.client.json.tmp.${crypto.randomBytes(6).toString("hex")}`);
  const clientPayload = {
    runtime,
    platform,
    configPath,
    port,
    daemonEntry,
    cliEntry,
    ...(winNodeBin ? { winNodeBin } : {}),
    ...(winDaemonEntry ? { winDaemonEntry } : {}),
    ...(winDaemonExe ? { winDaemonExe } : {})
  };
  fs.writeFileSync(tmpCfg, JSON.stringify(clientPayload, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(tmpCfg, 0o600);
  fs.renameSync(tmpCfg, clientConfigPath);

  let cliBin = null;
  if (process.platform === "win32") {
    const cmdPath = path.join(path.dirname(cliEntry), "..", "cdpdeck.cmd");
    const resolvedCmd = path.resolve(cmdPath);
    if (runtime === "rust" && targetExePath) {
      fs.writeFileSync(resolvedCmd, `@echo off\r\n"${targetExePath}" %*\r\n`, "utf8");
    } else {
      fs.writeFileSync(resolvedCmd, `@echo off\r\n"${cliNodeBin}" "${cliEntry}" %*\r\n`, "utf8");
    }
    cliBin = resolvedCmd;
  } else {
    const binDir = path.join(os.homedir(), ".local", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    cliBin = path.join(binDir, "cdpdeck");
    const tmpBin = path.join(binDir, `.cdpdeck.tmp.${crypto.randomBytes(6).toString("hex")}`);
    if (runtime === "rust" && cliSrcBin) {
      fs.copyFileSync(cliSrcBin, tmpBin);
    } else {
      const esc = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
      fs.writeFileSync(tmpBin, `#!/usr/bin/env sh\nexec ${esc(cliNodeBin)} ${esc(cliEntry)} "$@"\n`, { mode: 0o755 });
    }
    fs.chmodSync(tmpBin, 0o755);
    fs.renameSync(tmpBin, cliBin);
  }
  return { clientConfigPath, cliBin };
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

async function isHubRunning(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(600) });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.ok && data?.service === "cdpdeck");
  } catch {
    return false;
  }
}

function runPostInstallCli({ runtime, cliInfo, wslTargetDir, serverEntryDir, configPath, args }) {
  const cliArgs = [...args, ...(cliInfo ? [] : ["--config", configPath])];
  if (runtime === "rust") {
    const bin = cliInfo?.cliBin && process.platform !== "win32"
      ? cliInfo.cliBin
      : path.join(serverEntryDir, "..", "bin", process.platform === "win32" ? "cdpdeck.exe" : "cdpdeck");
    const useBin = fs.existsSync(bin) ? bin : path.join(SCRIPT_DIR, "bin", process.platform === "win32" ? "cdpdeck.exe" : "cdpdeck");
    const out = execFileSync(useBin, cliArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return JSON.parse(out.trim());
  }
  const nodeCli = path.join(wslTargetDir ? path.join(wslTargetDir, "server") : serverEntryDir, "cli.mjs");
  const out = execFileSync(process.execPath, [nodeCli, ...cliArgs], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(out.trim());
}

async function installViaWsl(opts) {
  const wasRunning = await isHubRunning(opts.port);
  const effectiveRuntime = resolveEffectiveRuntime(opts, "wsl");
  const env = {
    ...process.env,
    CDPDECK_TARGET_NAME: opts.target,
    CDPDECK_PORT: String(opts.port),
    CDPDECK_MODE: opts.mode,
    CDPDECK_RUNTIME: effectiveRuntime
  };
  if (opts.nodeBin) env.CDPDECK_NODE = opts.nodeBin;

  const stdout = execFileSync("bash", [path.join(SCRIPT_DIR, "install.sh")], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"]
  });

  const mcpConfigPath = path.join(SCRIPT_DIR, "mcp_config.json");
  let mcpConfig = null;
  if (opts.mode === "cli") {
    fs.rmSync(mcpConfigPath, { force: true });
  } else {
    mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  }

  const extId = execFileSync(process.execPath, [path.join(SCRIPT_DIR, "tools", "ext-id.mjs"), path.join(SCRIPT_DIR, "extension", "manifest.json")], {
    encoding: "utf8"
  }).trim();
  const pluginVersion = JSON.parse(fs.readFileSync(path.join(SCRIPT_DIR, "plugin.json"), "utf8")).version || "0.4.0-dev";
  const winProfile = execFileSync("/mnt/c/Windows/System32/cmd.exe", ["/c", "echo %USERPROFILE%"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
  const targetDir = `${winProfile}\\${opts.target}`;
  const wslTargetDir = execFileSync("wslpath", ["-u", targetDir], { encoding: "utf8" }).trim();
  const extensionDir = `${targetDir}\\extension`;
  const serverEntry = `${targetDir}\\server\\index.mjs`;
  const daemonEntry = `${targetDir}\\server\\daemon.mjs`;
  const winDaemonExe = `${targetDir}\\bin\\cdpdeck.exe`;
  const winNodePath = opts.nodeBin || "/mnt/c/Program Files/nodejs/node.exe";
  const winNodeBin = execFileSync("wslpath", ["-w", winNodePath], { encoding: "utf8" }).trim();

  let cliInfo = null;
  if (opts.mode === "both" || opts.mode === "cli") {
    cliInfo = installCliArtifacts({
      runtime: effectiveRuntime,
      platform: "wsl",
      configPath: path.join(wslTargetDir, "server", "config.json"),
      port: opts.port,
      daemonEntry: path.join(wslTargetDir, "server", "daemon.mjs"),
      cliEntry: path.join(wslTargetDir, "server", "cli.mjs"),
      cliNodeBin: process.execPath,
      cliSrcBin: path.join(SCRIPT_DIR, "bin", "cdpdeck"),
      winNodeBin,
      winDaemonEntry: daemonEntry,
      winDaemonExe: effectiveRuntime === "rust" ? winDaemonExe : null
    });
  }

  let serviceResult = null;
  let daemonRestarted = false;
  const wslConfigPath = path.join(wslTargetDir, "server", "config.json");
  if (opts.service) {
    serviceResult = runPostInstallCli({
      runtime: effectiveRuntime,
      cliInfo,
      wslTargetDir,
      serverEntryDir: path.join(SCRIPT_DIR, "server"),
      configPath: wslConfigPath,
      args: ["service", "install"]
    });
  } else if (wasRunning) {
    runPostInstallCli({
      runtime: effectiveRuntime,
      cliInfo,
      wslTargetDir,
      serverEntryDir: path.join(SCRIPT_DIR, "server"),
      configPath: wslConfigPath,
      args: ["daemon", "start"]
    });
    daemonRestarted = true;
  }

  if (opts.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          runtime: effectiveRuntime,
          platform: "wsl",
          mode: opts.mode,
          version: pluginVersion,
          targetDir,
          extensionDir,
          serverEntry,
          daemonEntry,
          ...(effectiveRuntime === "rust" ? { daemonExe: winDaemonExe } : {}),
          port: opts.port,
          extensionId: extId,
          mcpConfigPath: opts.mode === "cli" ? null : mcpConfigPath,
          ...(mcpConfig ? { mcpServer: mcpConfig.mcpServers.browser } : {}),
          ...(cliInfo ? { cliBin: cliInfo.cliBin, clientConfigPath: cliInfo.clientConfigPath } : {}),
          ...(serviceResult ? { service: serviceResult } : {}),
          ...(daemonRestarted ? { daemonRestarted: true } : {})
        },
        null,
        2
      ) + "\n"
    );
  } else {
    process.stdout.write(stdout);
    if (cliInfo) {
      console.log(`  Runtime:       ${effectiveRuntime}`);
      console.log(`  CLI binary:    ${cliInfo.cliBin}`);
      console.log(`  Client config: ${cliInfo.clientConfigPath}`);
    }
    if (serviceResult) {
      console.log(`  Service:       installed (${serviceResult.backend}, name=${serviceResult.name})`);
    } else if (daemonRestarted) {
      console.log("  Daemon:        restarted cleanly after upgrade");
    }
  }
}

async function installNative(opts) {
  const platformName = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
  const effectiveRuntime = resolveEffectiveRuntime(opts, platformName);
  const nodeBin = opts.nodeBin || process.execPath;
  const nodeVer = effectiveRuntime === "node" ? checkNodeVersion(nodeBin) : "rust";
  const homeDir = os.homedir();
  const targetDir = path.join(homeDir, opts.target);
  const resolvedHome = path.resolve(homeDir);
  const resolvedTarget = path.resolve(targetDir);
  if (path.dirname(resolvedTarget) !== resolvedHome) {
    throw new Error(`Resolved target '${resolvedTarget}' escapes home directory '${resolvedHome}'.`);
  }

  const wasRunning = await isHubRunning(opts.port);
  const existingCfg = path.join(targetDir, "server", "config.json");
  if (wasRunning && fs.existsSync(existingCfg)) {
    try {
      execFileSync(process.execPath, [path.join(SCRIPT_DIR, "server", "cli.mjs"), "--config", existingCfg, "daemon", "stop"], {
        env: { ...process.env, CDPDECK_CLIENT_CONFIG: "/nonexistent" },
        stdio: "ignore"
      });
    } catch {
      // best effort
    }
    if (process.platform === "win32") {
      await new Promise((r) => setTimeout(r, 400));
    }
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
  const pluginVersion = JSON.parse(fs.readFileSync(path.join(SCRIPT_DIR, "plugin.json"), "utf8")).version || "0.4.0-dev";

  // Stage extension/, server/, and optional bin/
  const stageDir = fs.mkdtempSync(path.join(targetDir, ".stage-"));
  const extLive = path.join(targetDir, "extension");
  const srvLive = path.join(targetDir, "server");
  const binLive = path.join(targetDir, "bin");
  const extOld = path.join(targetDir, "extension.old");
  const srvOld = path.join(targetDir, "server.old");
  const defaultBinOld = path.join(targetDir, "bin.old");
  if (fs.existsSync(binLive)) {
    for (const entry of fs.readdirSync(targetDir)) {
      if (entry === "bin.old" || entry.startsWith("bin.old.")) {
        try {
          fs.rmSync(path.join(targetDir, entry), { recursive: true, force: true });
        } catch {
          // still locked by an active Windows process (e.g. MCP client)
        }
      }
    }
  } else if (fs.existsSync(defaultBinOld)) {
    fs.renameSync(defaultBinOld, binLive);
  }
  const binOld = fs.existsSync(defaultBinOld)
    ? path.join(targetDir, `bin.old.${Date.now()}-${process.pid}`)
    : defaultBinOld;
  const exeName = platformName === "windows" ? "cdpdeck.exe" : "cdpdeck";
  let movedExt = false;
  let movedSrv = false;
  let movedBin = false;
  let placedExt = false;
  let placedSrv = false;
  let placedBin = false;

  try {
    fs.cpSync(path.join(SCRIPT_DIR, "extension"), path.join(stageDir, "extension"), { recursive: true });
    fs.cpSync(path.join(SCRIPT_DIR, "server"), path.join(stageDir, "server"), { recursive: true });
    if (effectiveRuntime === "rust") {
      fs.mkdirSync(path.join(stageDir, "bin"), { recursive: true });
      const stageBinPath = path.join(stageDir, "bin", exeName);
      fs.copyFileSync(path.join(SCRIPT_DIR, "bin", exeName), stageBinPath);
      if (process.platform !== "win32") fs.chmodSync(stageBinPath, 0o755);
    }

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
    if (effectiveRuntime === "rust" && fs.existsSync(binLive)) {
      fs.renameSync(binLive, binOld);
      movedBin = true;
    }
    fs.renameSync(path.join(stageDir, "extension"), extLive);
    placedExt = true;
    fs.renameSync(path.join(stageDir, "server"), srvLive);
    placedSrv = true;
    if (effectiveRuntime === "rust") {
      fs.renameSync(path.join(stageDir, "bin"), binLive);
      placedBin = true;
    }
    hardenFilePermissions(path.join(extLive, "bridge-config.js"));

    const serverEntry = path.join(srvLive, "index.mjs");
    const daemonEntry = path.join(srvLive, "daemon.mjs");
    const cliEntry = path.join(srvLive, "cli.mjs");
    const liveBinExe = path.join(binLive, exeName);
    const mcpServer =
      effectiveRuntime === "rust"
        ? { command: liveBinExe, args: ["mcp"] }
        : { command: nodeBin, args: [serverEntry] };
    const mcpConfigPath = path.join(SCRIPT_DIR, "mcp_config.json");
    if (opts.mode === "cli") {
      fs.rmSync(mcpConfigPath, { force: true });
    } else {
      const tmpMcp = path.join(SCRIPT_DIR, `.mcp_config.json.tmp.${crypto.randomBytes(6).toString("hex")}`);
      fs.writeFileSync(tmpMcp, JSON.stringify({ mcpServers: { browser: mcpServer } }, null, 2) + "\n", "utf8");
      fs.renameSync(tmpMcp, mcpConfigPath);
    }

    fs.rmSync(extOld, { recursive: true, force: true });
    fs.rmSync(srvOld, { recursive: true, force: true });
    try {
      fs.rmSync(binOld, { recursive: true, force: true });
    } catch {
      // deferred cleanup on Windows if an active MCP client still holds old binary
    }
    fs.rmSync(stageDir, { recursive: true, force: true });

    let cliInfo = null;
    if (opts.mode === "both" || opts.mode === "cli") {
      cliInfo = installCliArtifacts({
        runtime: effectiveRuntime,
        platform: platformName,
        configPath: path.join(srvLive, "config.json"),
        port: opts.port,
        daemonEntry,
        cliEntry,
        cliNodeBin: nodeBin,
        cliSrcBin: effectiveRuntime === "rust" ? liveBinExe : null,
        targetExePath: effectiveRuntime === "rust" ? liveBinExe : null
      });
    }

    let serviceResult = null;
    let daemonRestarted = false;
    const nativeCfgPath = path.join(srvLive, "config.json");
    if (opts.service) {
      serviceResult = runPostInstallCli({
        runtime: effectiveRuntime,
        cliInfo,
        serverEntryDir: srvLive,
        configPath: nativeCfgPath,
        args: ["service", "install"]
      });
    } else if (wasRunning) {
      runPostInstallCli({
        runtime: effectiveRuntime,
        cliInfo,
        serverEntryDir: srvLive,
        configPath: nativeCfgPath,
        args: ["daemon", "start"]
      });
      daemonRestarted = true;
    }

    if (opts.json) {
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            runtime: effectiveRuntime,
            platform: platformName,
            mode: opts.mode,
            version: pluginVersion,
            targetDir,
            extensionDir: extLive,
            serverEntry,
            daemonEntry,
            ...(effectiveRuntime === "rust" ? { daemonExe: liveBinExe } : {}),
            port: opts.port,
            extensionId: extId,
            mcpConfigPath: opts.mode === "cli" ? null : mcpConfigPath,
            ...(opts.mode === "cli" ? {} : { mcpServer }),
            ...(cliInfo ? { cliBin: cliInfo.cliBin, clientConfigPath: cliInfo.clientConfigPath } : {}),
            ...(serviceResult ? { service: serviceResult } : {}),
            ...(daemonRestarted ? { daemonRestarted: true } : {})
          },
          null,
          2
        ) + "\n"
      );
    } else {
      console.log(`Installed CDPDeck v${pluginVersion} (${nodeVer}, ${platformName}, mode=${opts.mode})!`);
      console.log(`  Target dir:    ${targetDir}`);
      console.log(`  Bridge port:   127.0.0.1:${opts.port}`);
      console.log(`  Extension ID:  ${extId}`);
      console.log("  1. Open Chrome -> chrome://extensions/ -> Enable Developer mode -> Load unpacked:");
      console.log(`     ${extLive}`);
      if (opts.mode !== "cli") {
        console.log("  2. Generated plugin MCP config:");
        console.log(`     ${mcpConfigPath}`);
      }
      if (cliInfo) {
        console.log(`  CLI binary:    ${cliInfo.cliBin}`);
        console.log(`  Client config: ${cliInfo.clientConfigPath}`);
      }
      if (serviceResult) {
        console.log(`  Service:       installed (${serviceResult.backend}, name=${serviceResult.name})`);
      } else if (daemonRestarted) {
        console.log("  Daemon:        restarted cleanly after upgrade");
      }
      console.log("  3. Reload the Chrome extension and start using `cdpdeck` or your MCP client.");
    }
  } catch (err) {
    // Best-effort rollback
    if (placedExt) fs.rmSync(extLive, { recursive: true, force: true });
    if (movedExt && fs.existsSync(extOld) && !fs.existsSync(extLive)) fs.renameSync(extOld, extLive);
    if (placedSrv) fs.rmSync(srvLive, { recursive: true, force: true });
    if (movedSrv && fs.existsSync(srvOld) && !fs.existsSync(srvLive)) fs.renameSync(srvOld, srvLive);
    if (placedBin) fs.rmSync(binLive, { recursive: true, force: true });
    if (movedBin && fs.existsSync(binOld) && !fs.existsSync(binLive)) fs.renameSync(binOld, binLive);
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

async function main() {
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
        "  --target <name>           Deployment folder under home/USERPROFILE (default: cdpdeck)",
        "  --port <port>             Local WebSocket bridge port (default: 19222)",
        "  --node <path>             Override Node.js executable path",
        "  --mode cli|both|mcp       Install CLI+Daemon (default), MCP, or both (default: cli)",
        "  --runtime auto|rust|node  Choose Rust single-binary or Node.js runtime (default: auto)",
        "  --service                 Register current-user autostart Daemon service after install",
        "  --native                  Force native Linux install even when running inside WSL",
        "  --json                    Print machine-readable JSON result (for AI agents)",
        "  -h, --help                Show this help"
      ].join("\n")
    );
    return;
  }
  validateOptions(opts);
  if (!opts.native && isWslWithWindowsInterop()) {
    await installViaWsl(opts);
  } else {
    await installNative(opts);
  }
}

main().catch((err) => {
  console.error(`Error: ${err?.message || err}`);
  process.exit(1);
});
