#!/usr/bin/env bash
# Unified reproducible installer, updater, and uninstaller for ASK (Agent Supervision Kernel)
# Supports Linux, macOS, and WSL. Keeps WSL and Windows installations explicitly separated.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_CLI="${REPO_ROOT}/dist/cli.js"

ACTION="install"
SKIP_BUILD=0
INSTALL_VSIX=0
VSIX_PATH=""
PROFILE=""
PACK_PATH=""
TARGET_DIR=""
PURGE_DATA=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --update) ACTION="update"; shift ;;
    --uninstall) ACTION="uninstall"; shift ;;
    --purge-data) PURGE_DATA=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --install-vsix) INSTALL_VSIX=1; shift ;;
    --vsix) VSIX_PATH="${2:-}"; shift 2 ;;
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --pack) PACK_PATH="${2:-}"; shift 2 ;;
    --target) TARGET_DIR="${2:-}"; shift 2 ;;
    -h|--help)
      cat <<'EOF'
Usage: ./scripts/install-ask.sh [options]
  --update             Update existing ASK installation (preserves user state & migrates legacy data)
  --uninstall          Remove ASK launchers & manifest (preserves ~/.ask data by default)
  --purge-data         With --uninstall, also remove ~/.ask state database
  --skip-build         Skip npm run package step
  --install-vsix       Install packaged VS Code .vsix extension if `code` is on PATH
  --vsix <path>        Explicit path to .vsix file
  --profile <name>     Sync a skill profile (minimal|standard|orchestration|review or pack profile)
  --pack <dir>         Optional external AgentKit-compatible profile pack directory
  --target <dir>       Target project directory for --profile sync
EOF
      exit 0
      ;;
    *) echo "[ASK] Unknown option: $1" >&2; exit 2 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  NVM_ROOT="${NVM_DIR:-${HOME:-}/.nvm}"
  if [[ -d "${NVM_ROOT}/versions/node" ]]; then
    BEST_NVM="$(ls -1 "${NVM_ROOT}/versions/node" 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "${BEST_NVM}" && -x "${NVM_ROOT}/versions/node/${BEST_NVM}/bin/node" ]]; then
      export PATH="${NVM_ROOT}/versions/node/${BEST_NVM}/bin:${PATH}"
    fi
  fi
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[ASK] Error: Node.js >= 20 (recommended >= 22.5) is required on PATH or NVM." >&2
  exit 1
fi

NODE_VER="$(node -v)"
NODE_MAJOR="$(printf '%s' "${NODE_VER#v}" | cut -d. -f1)"
if [[ -z "${NODE_MAJOR}" || "${NODE_MAJOR}" -lt 20 ]]; then
  echo "[ASK] Error: Node.js ${NODE_VER} is below the minimum supported Node 20 (Node 22.5+ recommended for native SQLite)." >&2
  echo "[ASK] Install a Linux-native Node 22+ inside this environment (e.g. via nvm or NodeSource) rather than mixing Windows/WSL binaries." >&2
  exit 1
fi

IS_WSL=0
if [[ -n "${WSL_DISTRO_NAME:-}" ]] || grep -qi microsoft /proc/version 2>/dev/null; then
  IS_WSL=1
fi

echo "[ASK] POSIX Runtime (WSL=${IS_WSL}) | Node $(node -v) | Repo: ${REPO_ROOT}"
if [[ "${IS_WSL}" -eq 1 && "${REPO_ROOT}" == /mnt/* ]]; then
  echo "[ASK] Note: Running inside WSL against a Windows-mounted repo (/mnt/...)."
  echo "[ASK] WSL launchers and state live in Linux \$HOME/.ask separately from Windows %USERPROFILE%\\.ask."
fi

if [[ "${ACTION}" == "uninstall" ]]; then
  if [[ ! -f "${DIST_CLI}" ]]; then
    echo "[ASK] dist/cli.js not found; remove ~/.ask/bin manually if needed." >&2
    exit 1
  fi
  if [[ "${PURGE_DATA}" -eq 1 ]]; then
    node "${DIST_CLI}" uninstall --purge-data
  else
    node "${DIST_CLI}" uninstall
  fi
  exit 0
fi

if [[ "${SKIP_BUILD}" -eq 0 ]]; then
  if ! command -v npm >/dev/null 2>&1; then
    echo "[ASK] Error: npm is required unless --skip-build is passed." >&2
    exit 1
  fi
  (
    cd "${REPO_ROOT}"
    if [[ ! -d node_modules ]]; then
      echo "[ASK] Installing npm dependencies..."
      npm ci
    fi
    echo "[ASK] Building ASK bundles..."
    npm run package
  )
fi

if [[ ! -f "${DIST_CLI}" ]]; then
  echo "[ASK] Error: Compiled CLI not found at ${DIST_CLI}." >&2
  exit 1
fi

echo "[ASK] Running unified '${ACTION}'..."
node "${DIST_CLI}" "${ACTION}"

BIN_DIR="${ASK_HOME:-${COCRUTV_HOME:-$HOME/.ask}}/bin"
# Post-install smoke verification (never trust exit code 0 alone: verify real stdout output)
INSTALLED_VER="$("${BIN_DIR}/ask" --version 2>&1 || true)"
if [[ -z "${INSTALLED_VER}" || "${INSTALLED_VER}" != *"ASK v"* ]]; then
  echo "[ASK] Error: installed launcher '${BIN_DIR}/ask --version' did not produce valid version output (got: '${INSTALLED_VER}')." >&2
  exit 1
fi
echo "[ASK] Verified installed launcher: ${INSTALLED_VER}"

if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
  echo "[ASK] Tip: Add ${BIN_DIR} to your shell PATH:"
  echo "      export PATH=\"${BIN_DIR}:\$PATH\""
fi

if [[ "${INSTALL_VSIX}" -eq 1 ]]; then
  if [[ -z "${VSIX_PATH}" ]]; then
    VSIX_PATH="$(ls -t "${REPO_ROOT}"/ask-agent-supervision-kernel-*.vsix 2>/dev/null | head -n 1 || true)"
  fi
  if [[ -n "${VSIX_PATH}" && -f "${VSIX_PATH}" ]] && command -v code >/dev/null 2>&1; then
    if code --list-extensions 2>/dev/null | grep -qi '^ProjetResurgence\.claude-opencode-usage-tracker$'; then
      echo "[ASK] Removing legacy VS Code extension ID (ProjetResurgence.claude-opencode-usage-tracker)..."
      code --uninstall-extension ProjetResurgence.claude-opencode-usage-tracker >/dev/null 2>&1 || true
    fi
    echo "[ASK] Installing VS Code extension from ${VSIX_PATH}..."
    code --install-extension "${VSIX_PATH}" --force
  else
    echo "[ASK] Skipping VSIX install (code CLI or .vsix not found)."
  fi
fi

if [[ -n "${PROFILE}" ]]; then
  SYNC_ARGS=(kit sync --profile "${PROFILE}")
  [[ -n "${PACK_PATH}" ]] && SYNC_ARGS+=(--pack "${PACK_PATH}")
  [[ -n "${TARGET_DIR}" ]] && SYNC_ARGS+=(--target "${TARGET_DIR}")
  echo "[ASK] Syncing profile '${PROFILE}'..."
  node "${DIST_CLI}" "${SYNC_ARGS[@]}"
fi

echo "[ASK] Running installation diagnostics (doctor)..."
node "${DIST_CLI}" doctor
