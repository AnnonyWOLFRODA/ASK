# COCRUTV Workstation, Claude Code / Codex & Android Setup Guide

This guide covers launching COCRUTV on your Windows workstation, connecting Claude Code and OpenAI Codex CLI safely (with dry-run preview, backups, and one-command rollback), and pairing a physical Android phone over a trusted network.

---

## 1. Launching COCRUTV on Windows

### Option A: CLI & Background Core Daemon

Build once if developing from source (or install globally via `npm link` so `cocrutv` and `cocrutv-mcp` are on your `PATH`):

```powershell
npm run package
```

Manage the headless HTTP + SSE daemon (listens on `127.0.0.1:4848` by default):

```powershell
# Start detached background daemon (PID & metadata stored in ~/.cocrutv/daemon.json)
node dist/cli.js daemon start --background

# Check daemon health, PID, and URL
node dist/cli.js daemon status

# Run full workstation diagnostics (Node/SQLite, daemon, Claude/Codex CLIs, hooks, locks, LAN IPs)
node dist/cli.js doctor

# Stop background daemon cleanly
node dist/cli.js daemon stop
```

### Option B: VS Code Extension

Package and install the `.vsix` extension:

```powershell
npm run vsix
code --install-extension claude-opencode-usage-tracker-3.1.0.vsix
```

Useful VS Code commands (Command Palette `Ctrl+Shift+P`):
- `Usage: Show Panel` — open the COCRUTV Control Center Webview
- `Usage: Start / Inspect Core Daemon` — ensure the embedded daemon is running
- `Usage: Run COCRUTV Doctor & Diagnostics` — open a diagnostic summary report
- `Usage: Configure Claude Code & Codex Integration` — preview workspace/global hook diffs, apply to workspace, or roll back
- `Usage: Release All Locks` — emergency unlock for all active file leases

---

## 2. Safe Claude Code & Codex Integration (Dry-Run, Backup, Rollback)

COCRUTV enforces anti-collision file locks across concurrent agents via:
1. **`PreToolUse` / `PostToolUse` hooks** (`Write|Edit|MultiEdit|NotebookEdit|apply_patch|patch|write_file|edit_file|create_file`), returning exit code `2` when another agent holds a file lock.
2. **MCP server (`dist/mcp-server.js`)** exposing `cocrutv_guarded_write`, `cocrutv_check_lock`, lock acquire/release/heartbeat, shared findings, and Kanban tools.

Existing user hooks (such as `rtk hook codex` in `~/.codex/hooks.json`) and existing MCP servers (such as `rea`) are **preserved non-destructively**.

### Preview Only (Dry-Run — Modifies Nothing)

```powershell
# Per-repository integration preview
node dist/cli.js integrate --scope workspace --dry-run --workspace C:\path\to\your\repo

# Global integration preview (~/.claude/settings.json, ~/.claude.json, ~/.codex/hooks.json, ~/.codex/config.toml)
node dist/cli.js integrate --scope global --dry-run
```

### Apply With Automatic Backup

```powershell
# Apply to a single repository first (recommended)
node dist/cli.js integrate --scope workspace --apply --workspace C:\path\to\your\repo

# Apply globally ONLY after reviewing the dry-run output (explicit --yes confirmation required)
node dist/cli.js integrate --scope global --apply --yes
```

Every `--apply` writes a timestamped snapshot and `manifest.json` under `~/.cocrutv/backups/<backupId>/` before touching any file.

### Rollback

```powershell
# List available backups
node dist/cli.js integrate --backups

# Restore original files (and delete newly created config files) from the latest backup
node dist/cli.js integrate --rollback

# Or roll back a specific backup ID
node dist/cli.js integrate --rollback <backupId>
```

---

## 3. Connecting a Physical Android Phone Over a Trusted Network

Never expose the daemon unauthenticated or on an untrusted public network. COCRUTV enforces a Bearer token (`401` without token, plus `Host` / `Origin` / `Sec-Fetch-Site` CSRF/DNS-rebinding guards) whenever bound to a non-loopback address.

### Step 1: Choose a Trusted Transport
- **Recommended**: Tailscale or WireGuard VPN (e.g., an encrypted tunnel interface such as `10.8.x.x` or `100.x.y.z` reported by `node dist/cli.js doctor`).
- **Alternative**: Trusted home/office Wi-Fi LAN (e.g., `192.168.x.x`), paired with a Windows Firewall rule scoped strictly to **Private** profiles and/or your subnet.

### Step 2: Configure a Strong Static Bearer Token & Non-Loopback Host

Set environment variables (or configure in `~/.cocrutv/config.json` / VS Code settings `claude-usage-monitor.daemon.*`):

```powershell
# Generate a 32-byte random hex token
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Create or update `~/.cocrutv/config.json`:

```json
{
  "daemonEnabled": true,
  "daemonHost": "100.64.0.2",
  "daemonPort": 4848,
  "daemonToken": "YOUR_GENERATED_HEX_TOKEN"
}
```

> Replace `100.64.0.2` with your VPN/WireGuard/Tailscale IP (preferred) or LAN IPv4 address from `node dist/cli.js doctor`. Binding directly to the tunnel/LAN IP is safer than `0.0.0.0`.

Restart the daemon so it picks up the new host and token:

```powershell
node dist/cli.js daemon stop
node dist/cli.js daemon start --background
```

### Step 3: Open Windows Firewall Scoped to Private/VPN Traffic (Run as Administrator)

```powershell
New-NetFirewallRule `
  -DisplayName "COCRUTV Daemon (Trusted Private Network)" `
  -Direction Inbound `
  -Protocol TCP `
  -LocalPort 4848 `
  -Profile Private `
  -Action Allow
```

### Step 4: Install & Pair the Android App

Build or install the debug APK:

```powershell
# Using the cached Gradle 8.10 binary on this workstation (or open android/ in Android Studio)
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
& "$env:USERPROFILE\.gradle\wrapper\dists\gradle-8.10-bin\deqhafrv1ntovfmgh0nh3npr9\gradle-8.10\bin\gradle.bat" -p android assembleDebug --no-daemon
adb install -r android\app\build\outputs\apk\debug\app-debug.apk
```

In the Android app (`COCRUTV Mobile` main screen):
1. Set **Daemon URL** (`editDaemonUrl`) to `http://<YOUR_WORKSTATION_VPN_OR_LAN_IP>:4848` (or `http://10.0.2.2:4848` when testing in the Android Emulator).
2. Set **Bearer Token** (`editDaemonToken`) to the exact `daemonToken` from Step 2.
3. Tap **Connect & Sync** (`btnConnect`) to verify `/api/v1/status`, then optionally tap **Live Alerts** (`btnToggleService`) to keep the foreground SSE notification monitor active.

*(Note: Android traffic uses HTTP within your trusted LAN/VPN tunnel (`usesCleartextTraffic="true"`). For exposure beyond a private tunnel, terminate TLS in front of `127.0.0.1:4848` via Caddy/Tailscale Serve.)*
