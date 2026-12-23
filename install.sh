#!/usr/bin/env bash
set -euo pipefail

# CDPDeck v2 — WSL -> Windows installer
# Requires explicit CDPDECK_TARGET_NAME to prevent accidental production overwrite.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

TARGET_NAME="${CDPDECK_TARGET_NAME:-}"
if [[ -z "${TARGET_NAME}" ]]; then
  echo "Error: CDPDECK_TARGET_NAME must be set explicitly (e.g. CDPDECK_TARGET_NAME=cdpdeck or CDPDECK_TARGET_NAME=cdpdeck-v2)." >&2
  exit 1
fi
if [[ "${TARGET_NAME}" == "." || "${TARGET_NAME}" == ".." || "${TARGET_NAME}" == *".."* || ! "${TARGET_NAME}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "Error: Invalid CDPDECK_TARGET_NAME '${TARGET_NAME}'." >&2
  exit 1
fi

PORT="${CDPDECK_PORT:-19222}"
if [[ ! "${PORT}" =~ ^[0-9]+$ ]] || (( PORT < 1024 || PORT > 65535 )); then
  echo "Error: Invalid CDPDECK_PORT '${PORT}'." >&2
  exit 1
fi

RUNTIME_MODE="${CDPDECK_RUNTIME:-auto}"
if [[ "${RUNTIME_MODE}" != "auto" && "${RUNTIME_MODE}" != "rust" && "${RUNTIME_MODE}" != "node" ]]; then
  echo "Error: Invalid CDPDECK_RUNTIME '${RUNTIME_MODE}' (expected auto|rust|node)." >&2
  exit 1
fi

BIN_EXE_SRC="${SCRIPT_DIR}/bin/cdpdeck.exe"
if [[ "${RUNTIME_MODE}" == "rust" ]]; then
  if [[ ! -f "${BIN_EXE_SRC}" ]]; then
    echo "Error: CDPDECK_RUNTIME=rust requested, but ${BIN_EXE_SRC} is missing. Run 'npm run build:rust' first." >&2
    exit 1
  fi
  EFFECTIVE_RUNTIME="rust"
elif [[ "${RUNTIME_MODE}" == "auto" ]]; then
  if [[ -f "${BIN_EXE_SRC}" ]]; then
    EFFECTIVE_RUNTIME="rust"
  else
    EFFECTIVE_RUNTIME="node"
  fi
else
  EFFECTIVE_RUNTIME="node"
fi

WIN_NODE="${CDPDECK_NODE:-/mnt/c/Program Files/nodejs/node.exe}"

if ! command -v wslpath >/dev/null 2>&1; then
  echo "Error: wslpath is required (run inside WSL)." >&2
  exit 1
fi

CMD_EXE="/mnt/c/Windows/System32/cmd.exe"
if [[ ! -x "${CMD_EXE}" ]]; then
  echo "Error: Windows cmd.exe interop is unavailable at ${CMD_EXE}." >&2
  exit 1
fi

WIN_PROFILE="$("${CMD_EXE}" /c 'echo %USERPROFILE%' < /dev/null 2>/dev/null | tr -d '\r\n')"
if [[ -z "${WIN_PROFILE}" || "${WIN_PROFILE}" == "%USERPROFILE%" ]]; then
  echo "Error: Could not detect Windows %USERPROFILE% via WSL interop." >&2
  exit 1
fi

WIN_NODE_VER=""
if [[ "${EFFECTIVE_RUNTIME}" == "node" ]]; then
  if [[ ! -x "${WIN_NODE}" ]]; then
    echo "Error: Windows Node.js not found at '${WIN_NODE}'. Set CDPDECK_NODE to override." >&2
    exit 1
  fi

  WIN_NODE_VER="$("${WIN_NODE}" -v < /dev/null 2>/dev/null | tr -d '\r\n')"
  WIN_NODE_MAJOR="${WIN_NODE_VER#v}"
  WIN_NODE_MAJOR="${WIN_NODE_MAJOR%%.*}"
  if [[ -z "${WIN_NODE_MAJOR}" ]] || (( WIN_NODE_MAJOR < 22 )); then
    echo "Error: Windows Node.js >= 22 is required (found '${WIN_NODE_VER}')." >&2
    exit 1
  fi
fi

WSL_PROFILE="$(wslpath -u "${WIN_PROFILE}")"
WSL_TARGET="${WSL_PROFILE}/${TARGET_NAME}"
WIN_TARGET="${WIN_PROFILE}\\${TARGET_NAME}"

# Canonicalize and ensure WSL_TARGET is strictly a direct child of WSL_PROFILE
if [[ "$(realpath -m "${WSL_TARGET}")" != "$(realpath -m "${WSL_PROFILE}")/${TARGET_NAME}" ]]; then
  echo "Error: Resolved target escapes user profile directory." >&2
  exit 1
fi

mkdir -p "${WSL_TARGET}"

# Prevent concurrent installs targeting the same directory
if ! command -v flock >/dev/null 2>&1; then
  echo "Error: flock is required to guard concurrent installs." >&2
  exit 1
fi
LOCK_FILE="${WSL_TARGET}/.install.lock"
exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  echo "Error: Another install.sh instance is already running for ${WSL_TARGET}." >&2
  exit 1
fi

# Validate or generate 64-hex pairing token and enforce strict current-user Windows ACL
TOKEN_FILE="${WSL_TARGET}/token"
PS_EXE="/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
if [[ ! -x "${PS_EXE}" ]]; then
  echo "Error: PowerShell unavailable at ${PS_EXE} for strict token ACL verification." >&2
  exit 1
fi

WIN_USER="$("${CMD_EXE}" /c 'echo %USERNAME%' < /dev/null 2>/dev/null | tr -d '\r\n')"
if [[ -z "${WIN_USER}" ]]; then
  echo "Error: Could not determine Windows %USERNAME% for token ACL." >&2
  exit 1
fi

TMP_TOKEN=""
STAGE_DIR=""
TMP_MCP_CONFIG=""
cleanup_tmp() {
  if [[ -n "${STAGE_DIR}" ]]; then rm -rf "${STAGE_DIR}"; fi
  if [[ -n "${TMP_TOKEN}" ]]; then rm -f "${TMP_TOKEN}"; fi
  if [[ -n "${TMP_MCP_CONFIG}" ]]; then rm -f "${TMP_MCP_CONFIG}"; fi
}
trap cleanup_tmp EXIT

harden_token_dacl() {
  local win_path="$1"
  WSLENV="${WSLENV:+${WSLENV}:}CDPDECK_ACL_PATH" CDPDECK_ACL_PATH="${win_path}" "${PS_EXE}" -NoProfile -Command '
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
  ' < /dev/null >/dev/null
}

INSTALL_TOKEN=""
if [[ -f "${TOKEN_FILE}" ]]; then
  EXISTING_TOKEN="$(tr -d '\r\n' < "${TOKEN_FILE}")"
  if [[ ! "${EXISTING_TOKEN}" =~ ^[0-9a-fA-F]{64}$ ]]; then
    echo "Error: Existing token at ${TOKEN_FILE} is malformed (expected 64 hex chars)." >&2
    exit 1
  fi
  WIN_TOKEN="$(wslpath -w "${TOKEN_FILE}")"
  if ! harden_token_dacl "${WIN_TOKEN}"; then
    echo "Error: Failed to apply/verify restrictive Windows ACL on ${WIN_TOKEN}." >&2
    exit 1
  fi
  INSTALL_TOKEN="${EXISTING_TOKEN,,}"
else
  TMP_TOKEN="$(mktemp "${WSL_TARGET}/.token.tmp.XXXXXX")"
  chmod 600 "${TMP_TOKEN}"
  : > "${TMP_TOKEN}"
  WIN_TMP_TOKEN="$(wslpath -w "${TMP_TOKEN}")"
  if ! harden_token_dacl "${WIN_TMP_TOKEN}"; then
    echo "Error: Failed to apply/verify restrictive Windows ACL on new token temp file." >&2
    exit 1
  fi
  node -e 'process.stdout.write(crypto.randomBytes(32).toString("hex") + "\n")' > "${TMP_TOKEN}"
  INSTALL_TOKEN="$(tr -d '\r\n' < "${TMP_TOKEN}")"
  mv -f "${TMP_TOKEN}" "${TOKEN_FILE}"
  TMP_TOKEN=""
fi

EXT_ID="$(node "${SCRIPT_DIR}/tools/ext-id.mjs" "${SCRIPT_DIR}/extension/manifest.json")"
PLUGIN_VERSION="$(node -e 'const fs=require("fs");console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version||"0.4.0-dev")' "${SCRIPT_DIR}/plugin.json")"

# Stage extension/, server/, and optional bin/ completely before replacing deployed directories
STAGE_DIR="$(mktemp -d "${WSL_TARGET}/.stage.XXXXXX")"
cp -r "${SCRIPT_DIR}/extension" "${SCRIPT_DIR}/server" "${STAGE_DIR}/"
has_stage_bin=0
if [[ "${EFFECTIVE_RUNTIME}" == "rust" ]]; then
  mkdir -p "${STAGE_DIR}/bin"
  cp "${BIN_EXE_SRC}" "${STAGE_DIR}/bin/cdpdeck.exe"
  chmod 755 "${STAGE_DIR}/bin/cdpdeck.exe"
  has_stage_bin=1
fi

# Harden staged bridge-config.js DACL BEFORE writing pairing token into it
STAGE_BRIDGE_CFG="${STAGE_DIR}/extension/bridge-config.js"
rm -f "${STAGE_BRIDGE_CFG}"
: > "${STAGE_BRIDGE_CFG}"
chmod 600 "${STAGE_BRIDGE_CFG}"
WIN_STAGE_BRIDGE_CFG="$(wslpath -w "${STAGE_BRIDGE_CFG}")"
if ! harden_token_dacl "${WIN_STAGE_BRIDGE_CFG}"; then
  echo "Error: Failed to apply/verify restrictive Windows ACL on staged bridge-config.js." >&2
  exit 1
fi

CDPDECK_BRIDGE_TOKEN="${INSTALL_TOKEN}" node -e '
  const fs = require("fs");
  const [cfgPath, bridgeCfgPath, portStr, extId, version] = process.argv.slice(1);
  const port = Number(portStr);
  const token = process.env.CDPDECK_BRIDGE_TOKEN || "";
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    throw new Error("Missing or invalid CDPDECK_BRIDGE_TOKEN");
  }
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ port, allowedExtensionIds: [extId], version, tokenFile: "../token" }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    bridgeCfgPath,
    `// Auto-generated by install.sh\nexport const BRIDGE_CONFIG = {\n  port: ${port},\n  token: ${JSON.stringify(token.toLowerCase())}\n};\n`,
    "utf8"
  );
' "${STAGE_DIR}/server/config.json" "${STAGE_BRIDGE_CFG}" "${PORT}" "${EXT_ID}" "${PLUGIN_VERSION}"

# Atomic swap per subdirectory with resilient flag-tracked rollback on failure
# Recover any unrecovered .old backup from an interrupted prior install; refuse to destroy .old if live dir also exists
if [[ -d "${WSL_TARGET}/extension.old" ]]; then
  if [[ ! -d "${WSL_TARGET}/extension" ]]; then
    mv "${WSL_TARGET}/extension.old" "${WSL_TARGET}/extension"
  else
    echo "Error: Both ${WSL_TARGET}/extension and ${WSL_TARGET}/extension.old exist from an interrupted rollback. Inspect and resolve manually before reinstalling." >&2
    exit 1
  fi
fi
if [[ -d "${WSL_TARGET}/server.old" ]]; then
  if [[ ! -d "${WSL_TARGET}/server" ]]; then
    mv "${WSL_TARGET}/server.old" "${WSL_TARGET}/server"
  else
    echo "Error: Both ${WSL_TARGET}/server and ${WSL_TARGET}/server.old exist from an interrupted rollback. Inspect and resolve manually before reinstalling." >&2
    exit 1
  fi
fi
if [[ -d "${WSL_TARGET}/bin" ]]; then
  for old_bin in "${WSL_TARGET}"/bin.old*; do
    if [[ -e "${old_bin}" ]]; then
      rm -rf "${old_bin}" 2>/dev/null || true
    fi
  done
elif [[ -d "${WSL_TARGET}/bin.old" ]]; then
  mv "${WSL_TARGET}/bin.old" "${WSL_TARGET}/bin"
fi

BIN_BACKUP_NAME="bin.old"
if [[ -e "${WSL_TARGET}/${BIN_BACKUP_NAME}" ]]; then
  BIN_BACKUP_NAME="bin.old.$(date +%s)-$$"
fi

moved_ext=0
moved_srv=0
moved_bin=0
placed_ext=0
placed_srv=0
placed_bin=0
rb_errors=()

rollback_one() {
  local name="$1"
  local moved="$2"
  local placed="$3"
  local backup_name="${4:-${name}.old}"
  local live="${WSL_TARGET}/${name}"
  local old="${WSL_TARGET}/${backup_name}"

  if (( moved == 1 )); then
    if [[ ! -d "${old}" ]]; then
      rb_errors+=("missing or non-directory backup ${backup_name} (preserved current ${name})")
      return 1
    fi
    if (( placed == 1 )); then
      if ! rm -rf "${live}"; then
        rb_errors+=("remove new ${name}")
        return 1
      fi
    fi
    if [[ -e "${live}" ]]; then
      rb_errors+=("restore ${backup_name} (target still exists)")
      return 1
    fi
    if ! mv -T "${old}" "${live}"; then
      rb_errors+=("restore ${backup_name}")
      return 1
    fi
  elif (( placed == 1 )); then
    if ! rm -rf "${live}"; then
      rb_errors+=("remove new ${name}")
      return 1
    fi
  fi
  return 0
}

rollback_swap() {
  rb_errors=()
  rollback_one extension "${moved_ext}" "${placed_ext}" || true
  rollback_one server "${moved_srv}" "${placed_srv}" || true
  rollback_one bin "${moved_bin}" "${placed_bin}" "${BIN_BACKUP_NAME}" || true
  if (( ${#rb_errors[@]} > 0 )); then
    return 1
  fi
  return 0
}

# If an existing daemon is running on PORT, stop it gracefully so Windows releases locks on bin/cdpdeck.exe before swap
if [[ -f "${WSL_TARGET}/server/config.json" ]]; then
  if node -e '
    (async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${process.argv[1]}/`, { signal: AbortSignal.timeout(600) });
        process.exit(res.ok ? 0 : 1);
      } catch {
        process.exit(1);
      }
    })();
  ' "${PORT}" >/dev/null 2>&1; then
    CDPDECK_CLIENT_CONFIG=/nonexistent node "${SCRIPT_DIR}/server/cli.mjs" --config "${WSL_TARGET}/server/config.json" daemon stop >/dev/null 2>&1 || true
    sleep 0.4
  fi
fi

swap_failed=0
if [[ -d "${WSL_TARGET}/extension" ]]; then
  mv -T "${WSL_TARGET}/extension" "${WSL_TARGET}/extension.old" && moved_ext=1 || swap_failed=1
fi
if (( swap_failed == 0 )) && [[ -d "${WSL_TARGET}/server" ]]; then
  mv -T "${WSL_TARGET}/server" "${WSL_TARGET}/server.old" && moved_srv=1 || swap_failed=1
fi
if (( swap_failed == 0 && has_stage_bin == 1 )) && [[ -d "${WSL_TARGET}/bin" ]]; then
  mv -T "${WSL_TARGET}/bin" "${WSL_TARGET}/${BIN_BACKUP_NAME}" && moved_bin=1 || swap_failed=1
fi
if (( swap_failed == 0 )); then
  mv -T "${STAGE_DIR}/extension" "${WSL_TARGET}/extension" && placed_ext=1 || swap_failed=1
fi
if (( swap_failed == 0 )); then
  mv -T "${STAGE_DIR}/server" "${WSL_TARGET}/server" && placed_srv=1 || swap_failed=1
fi
if (( swap_failed == 0 && has_stage_bin == 1 )); then
  mv -T "${STAGE_DIR}/bin" "${WSL_TARGET}/bin" && placed_bin=1 || swap_failed=1
fi
if (( swap_failed == 0 )); then
  if ! WIN_LIVE_BRIDGE_CFG="$(wslpath -w "${WSL_TARGET}/extension/bridge-config.js")"; then
    swap_failed=1
  elif ! harden_token_dacl "${WIN_LIVE_BRIDGE_CFG}"; then
    swap_failed=1
  fi
fi

# Generate repo mcp_config.json atomically BEFORE removing .old backups (unless CDPDECK_MODE=cli)
if (( swap_failed == 0 )) && [[ "${CDPDECK_MODE:-cli}" == "cli" ]]; then
  rm -f "${SCRIPT_DIR}/mcp_config.json"
elif (( swap_failed == 0 )) && [[ "${CDPDECK_MODE:-cli}" != "cli" ]]; then
  if ! TMP_MCP_CONFIG="$(mktemp "${SCRIPT_DIR}/.mcp_config.json.tmp.XXXXXX")"; then
    swap_failed=1
  elif [[ "${EFFECTIVE_RUNTIME}" == "rust" ]]; then
    MCP_CMD="${WSL_TARGET}/bin/cdpdeck.exe"
    if ! node -e '
      const fs = require("fs");
      const [outPath, cmd] = process.argv.slice(1);
      const data = { mcpServers: { browser: { command: cmd, args: ["mcp"] } } };
      fs.writeFileSync(outPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    ' "${TMP_MCP_CONFIG}" "${MCP_CMD}"; then
      swap_failed=1
    elif ! mv -f "${TMP_MCP_CONFIG}" "${SCRIPT_DIR}/mcp_config.json"; then
      swap_failed=1
    else
      TMP_MCP_CONFIG=""
    fi
  else
    WIN_SERVER="${WIN_TARGET}\\server\\index.mjs"
    if ! node -e '
      const fs = require("fs");
      const [outPath, winNode, winServer] = process.argv.slice(1);
      const data = {
        mcpServers: {
          browser: {
            command: winNode,
            args: [winServer]
          }
        }
      };
      fs.writeFileSync(outPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    ' "${TMP_MCP_CONFIG}" "${WIN_NODE}" "${WIN_SERVER}"; then
      swap_failed=1
    elif ! mv -f "${TMP_MCP_CONFIG}" "${SCRIPT_DIR}/mcp_config.json"; then
      swap_failed=1
    else
      TMP_MCP_CONFIG=""
    fi
  fi
fi

if (( swap_failed == 1 )); then
  if rollback_swap; then
    echo "Error: Failed to swap staged extension/server/bin or write mcp_config.json; rolled back cleanly." >&2
  else
    echo "Error: Failed to swap staged extension/server/bin or write mcp_config.json; PARTIAL ROLLBACK — failed steps: ${rb_errors[*]}; preserved .old backups." >&2
  fi
  exit 1
fi
rm -rf "${WSL_TARGET}/extension.old" "${WSL_TARGET}/server.old"
for old_bin in "${WSL_TARGET}"/bin.old*; do
  if [[ -e "${old_bin}" ]]; then
    rm -rf "${old_bin}" 2>/dev/null || \
      echo "Note: Deferred cleanup of $(basename "${old_bin}") (still mapped by an active process such as MCP client); it will be cleaned automatically on next install." >&2
  fi
done

if [[ "${EFFECTIVE_RUNTIME}" == "rust" ]]; then
  echo "Installed CDPDeck v${PLUGIN_VERSION} (rust runtime)!"
else
  echo "Installed CDPDeck v${PLUGIN_VERSION} (node ${WIN_NODE_VER})!"
fi
echo "  Target dir:    ${WIN_TARGET}"
echo "  Bridge port:   127.0.0.1:${PORT}"
echo "  Extension ID:  ${EXT_ID}"
echo "  1. Open Chrome -> chrome://extensions/ -> Enable Developer mode -> Load unpacked:"
echo "     ${WIN_TARGET}\\extension"
if [[ "${CDPDECK_MODE:-cli}" != "cli" ]]; then
  echo "  2. Generated plugin MCP config:"
  echo "     ${SCRIPT_DIR}/mcp_config.json"
  echo "  3. Restart your MCP client to activate."
fi
