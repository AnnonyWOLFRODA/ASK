# ASK Workstation, Claude Code / Codex / Antigravity & Android Setup Guide

This guide covers launching **ASK — Agent Supervision Kernel** on your workstation, connecting Claude Code, OpenAI Codex CLI, and Antigravity CLI (`agy`) safely (with dry-run preview, backups, and one-command rollback), and pairing a physical Android phone over a trusted network.

---

## 1. Launching ASK on Windows / WSL / Linux

### Option A: CLI & Background Core Daemon

Build once if developing from source (or run `.\scripts\install-ask.ps1 -AddToUserPath` / `./scripts/install-ask.sh` so `ask` and `ask-mcp` are on your `PATH`):

```powershell
npm run package
```

Manage the headless HTTP + SSE daemon (listens on `127.0.0.1:4848` by default):

```powershell
# Start detached background daemon (PID & metadata stored in ~/.ask/daemon.json)
ask daemon start --background

# Check daemon health, PID, and URL
ask daemon status

# Run full workstation diagnostics (Node/SQLite, daemon, Claude/Codex/Antigravity CLIs, hooks, locks, LAN IPs)
ask doctor

# Set hierarchical notification profile (autonomous | balanced | debug)
ask notifications profile autonomous --scope global

# Stop background daemon cleanly
ask daemon stop
```

### Option B: VS Code Extension

Package and install the `.vsix` extension:

```powershell
npm run vsix
code --install-extension ask-agent-supervision-kernel-<version>.vsix --force
```

Useful VS Code commands (Command Palette `Ctrl+Shift+P`):
- `ASK: Open Agent Supervision Kernel` — open the ASK Control Center Webview
- `ASK: Set Notification Profile (Autonomous / Balanced / Debug)` — switch notification filtering profile
- `ASK: Start / Inspect Core Daemon` — ensure the detached daemon is running
- `ASK: Run Doctor & Diagnostics` — open a diagnostic summary report
- `ASK: Configure Claude Code & Codex Integration` — preview workspace/global hook diffs, apply to workspace, or roll back
- `ASK: Release All Locks` — emergency unlock for all active file leases

---

## 2. Safe Claude Code & Codex Integration (Dry-Run, Backup, Rollback)

ASK enforces anti-collision file locks across concurrent agents via:
1. **`PreToolUse` / `PostToolUse` hooks** (`Write|Edit|MultiEdit|NotebookEdit|apply_patch|patch|write_file|edit_file|create_file`), returning exit code `2` when another agent holds a file lock.
2. **MCP server (`ask-mcp` / `dist/mcp-server.js`)** exposing `ask_guarded_write`, `ask_check_lock`, `ask_list_decisions`, lock acquire/release/heartbeat, shared findings, and Kanban tools.

Existing user hooks and existing MCP servers are **preserved non-destructively**. Any legacy `cocrutv` MCP entries are upgraded cleanly to `ask` with an automatic rollback snapshot.

### Preview Only (Dry-Run — Modifies Nothing)

```powershell
# Per-repository integration preview
ask integrate --scope workspace --dry-run --workspace C:\path\to\your\repo

# Global integration preview (~/.claude/settings.json, ~/.claude.json, ~/.codex/hooks.json, ~/.codex/config.toml)
ask integrate --scope global --dry-run
```

### Apply With Automatic Backup

```powershell
# Apply to a single repository first (recommended)
ask integrate --scope workspace --apply --workspace C:\path\to\your\repo

# Apply globally ONLY after reviewing the dry-run output (explicit --yes confirmation required)
ask integrate --scope global --apply --yes
```

Every `--apply` writes a timestamped snapshot and `manifest.json` under `~/.ask/backups/<backupId>/` before touching any file.

### Rollback

```powershell
ask integrate --backups
ask integrate --rollback
ask integrate --rollback <backupId>
```

---

## 3. Connecting a Physical Android Phone Over a Trusted Network

Never expose the daemon unauthenticated or on an untrusted public network. ASK enforces a Bearer token (`401` without token, plus `Host` / `Origin` / `Sec-Fetch-Site` CSRF/DNS-rebinding guards) whenever bound to a non-loopback address.

The Android companion app respects ASK's hierarchical notification contract: notifications routed internally to an orchestrator or another agent (`recipient !== "human"` or `deliverToUser === false`) are **never** surfaced on the phone.

### Step 1: Choose a Trusted Transport
- **Recommended**: Tailscale or WireGuard VPN (e.g., an encrypted tunnel interface reported by `ask doctor`).
- **Alternative**: Trusted home/office Wi-Fi LAN (e.g., `192.168.x.x`), paired with a Windows Firewall rule scoped strictly to **Private** profiles and/or your subnet.

### Step 2: Configure a Strong Static Bearer Token & Non-Loopback Host

Set environment variables (`ASK_DAEMON_HOST`, `ASK_DAEMON_PORT`, `ASK_DAEMON_TOKEN`) or configure in `~/.ask/config.json` / VS Code settings `ask.daemon.*`:

```powershell
# Generate a 32-byte random hex token
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Create or update `~/.ask/config.json`:

```json
{
  "daemonEnabled": true,
  "daemonHost": "100.64.0.2",
  "daemonPort": 4848,
  "daemonToken": "YOUR_GENERATED_HEX_TOKEN"
}
```

Restart the daemon so it picks up the new host and token:

```powershell
ask daemon stop
ask daemon start --background
```

### Step 3: Open Windows Firewall Scoped to Private/VPN Traffic (Run as Administrator)

```powershell
New-NetFirewallRule `
  -DisplayName "ASK Daemon (Trusted Private Network)" `
  -Direction Inbound `
  -Protocol TCP `
  -LocalPort 4848 `
  -Profile Private `
  -Action Allow
```

### Step 4: Install & Pair the Android App

In the Android app (**ASK Mobile** main screen):
1. Set **Daemon URL** to `http://<YOUR_WORKSTATION_VPN_OR_LAN_IP>:4848` (or `http://10.0.2.2:4848` in the Android Emulator).
2. Set **Bearer Token** to the exact `daemonToken` from Step 2.
3. Tap **Connect & Sync** to verify `/api/v1/status`, then tap **Live Alerts** to activate the foreground SSE monitor (channels: `ask_service`, `ask_intervention`, `ask_quota`, `ask_locks`).

*(Note: Android traffic uses HTTP within your trusted LAN/VPN tunnel. For exposure beyond a private tunnel, terminate TLS in front of `127.0.0.1:4848` via Caddy/Tailscale Serve.)*
