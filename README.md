# ASK — Agent Supervision Kernel

**ASK — Agent Supervision Kernel** is a local-first supervision, coordination, and multi-provider orchestration kernel for AI coding agents (**Claude Code**, **OpenAI Codex CLI**, **Google Antigravity CLI (`agy`)**, **Gemini CLI**, **OpenCode CLI**, and **deterministic zero-LLM runners**).

Instead of acting as the manual relay between four independent agent terminals, you provide a global objective to ASK and let the daemon decompose tasks into a dependency DAG, dispatch work in parallel across providers inside isolated Git worktrees, enforce exit-criteria qualification loops, coordinate inter-agent messaging under strict trust boundaries, route internal vs human approvals through hierarchical notification profiles, and consolidate verified work onto a dedicated integration branch — without touching your checked-out branch.

---

## Core Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                          Clients (Single Source of Truth)               │
│  VS Code Extension (`ask.*`) · CLI (`ask`) · MCP (`ask-mcp`)            │
│  Android Companion App (HTTP/SSE `/api/v1/*`)                           │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ HTTP / SSE / SQLite WAL
┌───────────────────────────────────▼─────────────────────────────────────┐
│                      ASK Control Plane Daemon                           │
│  • MissionOrchestrator (DAG, parallel scheduler, recovery, fallback)    │
│  • PolicyConfig & PolicyEnforcer (Global → Project → Mission, secrets)  │
│  • Hierarchical Authorizations & NotificationHub (autonomous/bal/debug) │
│  • WorkspaceIsolationManager (Git worktrees, write-scope locks, stack)  │
│  • QualificationLoop (compile/test/lint/contract/audit + anti-cheat)    │
│  • PeerMessageBus (`ask-peer/v1`, untrusted authority, rate/dedup)      │
│  • SessionLockEngine (atomic SQLite fencing leases, Win/WSL path norm)  │
│  • ProviderRegistry (verified / estimated / unknown quotas + burn rate) │
│  • KanbanSyncHub (Local Markdown, GitHub Issues, Linear, Notion, CLI)   │
│  • KitManager (reproducible install/update, built-in & AgentKit packs)  │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ Official CLIs / Zero-LLM Runner
┌───────────────────────────────────▼─────────────────────────────────────┐
│  Claude Code · Codex CLI · Antigravity (`agy`) · Gemini · OpenCode · Local │
└─────────────────────────────────────────────────────────────────────────┘
```

- Architecture & security boundaries: [docs/CONVERGENCE_ARCHITECTURE.md](docs/CONVERGENCE_ARCHITECTURE.md)
- Definitive identity, migration & repository rename runbook: [docs/MIGRATION_AND_RENAME.md](docs/MIGRATION_AND_RENAME.md)
- Workstation, hooks & Android setup: [docs/SETUP_AND_ANDROID.md](docs/SETUP_AND_ANDROID.md)
- Future backlog study (Distributed Workers): [docs/DISTRIBUTED_WORKERS_STUDY.md](docs/DISTRIBUTED_WORKERS_STUDY.md)

---

## Key Capabilities

### 1. Multi-Provider Orchestration & 7-Axis Taxonomy
ASK explicitly separates **Provider** (`anthropic`, `openai`, `google`, `opencode`, `local`), **Execution Engine** (`claude-code`, `codex-cli`, `antigravity-cli`, `gemini-cli`, `opencode-cli`, `deterministic-local`), **Model** (`auto` or explicit — no hardcoded orchestrator model), **Effort** (`low`/`medium`/`high`/`max`), **Workflow Role** (`orchestrator`, `architect`, `implementer`, `tester`, `reviewer`, `auditor`, `integrator`), **Session**, and **Capabilities**.

- **Deterministic zero-LLM operations**: DAG cycle validation, topological sorting, multi-clause decomposition, Git worktree setup, compile/test/lint/contract gates, and stacked PR manifests run locally without spending LLM tokens.
- **Persistent & resumable**: Missions, tasks, artifacts, attempts, approvals, and authorization decision audits persist in SQLite WAL (`~/.ask/state.db`). Restarting the daemon recovers interrupted tasks without re-executing already-completed work.
- **Detached daemon persistence**: VS Code prefers attaching to/spawning a detached background daemon so closing VS Code never aborts running missions.

### 2. Hierarchical Authorizations & Notification Profiles
- **Strict authority vs recipient separation**: Every authorization request explicitly records `decidingAuthority` (`human | orchestrator | policy_engine`), `requestRecipient` (`human | orchestrator | agent`), `delegationScope`, and `humanEscalation`.
- **Zero noise for internal agent routing**: Requests routed exclusively to an orchestrator or another agent **never** wake the user on Desktop, VS Code, `ntfy`, or Android — while remaining 100% recorded in the persistent SQLite `decision_audit` log (`ask decisions list` / `GET /api/v1/decisions` / MCP `ask_list_decisions`).
- **Anti-privilege-escalation**: A delegated authorization can never exceed rights granted by the user. Non-delegatable actions (`git_push`, `merge_to_main`, `release_publish`, `destructive_fs`, `credential_access`, `schema_migration`) always escalate to a human, and peer/agent messages can never satisfy a human approval gate.
- **Configurable notification profiles** (global & per-project via `ask notifications profile <autonomous|balanced|debug>` or VS Code `ask.notifications.profile`):
  - `autonomous`: notifies the user ONLY for indispensable human approvals, unrecoverable blockers, critical quota/error events, and mission completions.
  - `balanced`: standard supervision notifications (warnings, lock conflicts, approvals, completions) with internal agent requests still silenced.
  - `debug`: full diagnostic stream for human-targeted events (still never paging the user for internal orchestrator/agent-only requests).

### 3. Providers & Antigravity CLI (`agy`) Qualification
Each provider clearly distinguishes **quota tracking**, **provider discovery**, and **autonomous execution**, with honest `verified`, `estimated`, and `unknown` confidence levels:

| Provider / Engine | Quota Tracking | Autonomous Headless Execution | Official Install Command |
| --- | --- | --- | --- |
| **Claude Code (`claude-code`)** | Verified (OAuth `/api/oauth/usage`) | Live-qualified (`claude -p --output-format json`) | `npm i -g @anthropic-ai/claude-code` |
| **OpenAI Codex (`codex-cli`)** | Verified (`codex app-server` JSON-RPC) | Live-qualified (`codex exec --json -s ...`) | `npm i -g @openai/codex` |
| **Antigravity (`antigravity-cli` / `agy`)** | Verified (`agy usage --json`, ≥ v1.5.22) | Live-qualified in WSL (`agy --print --output-format json --mode ... --sandbox`) | Linux/WSL/macOS: `curl -fsSL https://antigravity.google/cli/install.sh \| bash`<br>Windows PowerShell: `irm https://antigravity.google/cli/install.ps1 \| iex` |
| **OpenCode / Routatic** | Estimated (local SQLite spend) | Optional CLI (`opencode-cli`) | `opencode` |
| **GitHub Copilot / Direct APIs** | Verified (Copilot/DeepSeek) or Estimated/Unknown | Policy/Quota telemetry | — |
| **Deterministic Local** | Zero-LLM | Live-qualified (`deterministic-local`) | Built-in |

### 4. Git Worktree Isolation & Autonomous Qualification Loops
- Parallel tasks execute on dedicated branches (`ask/task/...`) inside isolated Git worktrees with atomic SQLite fencing-token write-scope locks (`BEGIN IMMEDIATE`), symlink-escape quarantine, and Git submodule pointer protection.
- Deterministic exit criteria (`compile`, `test`, `lint`, `contract`, `functional`, `visual`) plus independent `audit` gates distinct from the author, test-integrity anti-cheat guards, and zero-progress escalation.
- Explicit work lifecycle: `planned` → `implemented` → `tested` → `audited` → `integrated` → `published`.

---

## Installation, Migration, Updates & Rollback

### Prerequisites
- **Node.js ≥ 20** (Node.js **22.5+** / **24** recommended for built-in `node:sqlite` WAL persistence; automatic JSON fallback on older Node 20).
- **Git** (for worktree isolation and progressive integration).
- Any official agent CLIs you wish to orchestrate (`claude`, `codex`, `agy`, `gemini`, `opencode`).

### Option A — Install VS Code Extension from GitHub Release
1. Download `ask-agent-supervision-kernel-<version>.vsix` from the GitHub Releases page (or run `ask update --check`).
2. Install in VS Code:
   ```bash
   code --install-extension ask-agent-supervision-kernel-<version>.vsix --force
   ```
3. Open **ASK — Agent Supervision Kernel** from the status bar or Command Palette (`ASK: Open Agent Supervision Kernel`).

### Option B — Unified Source Install / Update (Windows PowerShell)
```powershell
# Clean install or upgrade (safely migrates legacy ~/.cocrutv -> ~/.ask, builds bundles, writes ~/.ask/bin launchers, runs doctor)
.\scripts\install-ask.ps1 -AddToUserPath -InstallVsix

# Coordinated update (preserves ~/.ask/state.db, policies & backups)
git pull
.\scripts\install-ask.ps1 -Update -InstallVsix

# Clean uninstall (removes launchers & manifest; preserves ~/.ask user data by default)
.\scripts\install-ask.ps1 -Uninstall
```

### Option C — Unified Source Install / Update (Linux / macOS / WSL)
> **Windows & WSL separation:** Windows and WSL installations stay strictly separated (`%USERPROFILE%\.ask` vs Linux `$HOME/.ask`). Install Linux-native Node.js ≥ 22 inside WSL rather than mixing Windows/WSL binaries or paths.

```bash
./scripts/install-ask.sh --install-vsix
./scripts/install-ask.sh --update --install-vsix
./scripts/install-ask.sh --uninstall
```

### Safe Idempotent Migration from Legacy Installations
```bash
ask migrate --dry-run    # Preview non-destructive copy from ~/.cocrutv -> ~/.ask
ask migrate              # Execute idempotent migration (legacy ~/.cocrutv preserved for rollback)
ask integrate --scope workspace --dry-run
ask integrate --scope workspace --apply
```
See [docs/MIGRATION_AND_RENAME.md](docs/MIGRATION_AND_RENAME.md) for full rollback instructions, temporary invisible aliases, and extension/app ID impact analysis.

---

## Quick CLI Reference

```bash
# Diagnostics, updates, migration & background daemon
ask doctor
ask migrate --dry-run
ask update --check
ask daemon start --background
ask daemon status

# Hierarchical notifications & decision audit log
ask notifications profile autonomous --scope global
ask notifications profile balanced --scope project
ask decisions list --limit 50

# Multi-provider missions, dynamic DAG revision & human arbitrations
ask mission plan --objective "Evolve API v2 contract, update consumers in parallel, test and audit" --mode llm_assisted
ask mission create "Implement module A; implement module B; run independent audit" --start
ask mission list
ask mission status <missionId>
ask mission pause <missionId>
ask mission resume <missionId>
ask mission reassign <missionId> <taskId> --provider google --engine antigravity-cli --model gemini-4-hydrogen-low --effort low
ask approval list
ask approval approve <approvalId> --auto-resume

# Inter-agent peer bus, policies & AgentKit-compatible skill profiles
ask peers list
ask policy show
ask policy validate
ask kit profiles
ask kit sync --profile orchestration --target /path/to/repo
```

---

## Multi-Provider Configuration Example

Copy [assets/examples/ask.config.multi-provider.json](assets/examples/ask.config.multi-provider.json) to `~/.ask/ask.config.json` (global) or `<repo>/.ask/ask.config.json` (project override) to configure engines, preferred/fallback routing, notification profiles, delegation scopes, concurrency limits, retry budgets, Git worktree settings, and approval-gated actions without modifying code.

---

## Testing & Verification

```bash
npm run package      # Type-check + ESLint + production esbuild bundle
npm test             # Full unit, security, migration & orchestration suite (node:test)
npm run test:vscode  # Real VS Code Extension Development Host E2E suite
npm run vsix         # Package clean .vsix artifact
```

---

## License

MIT — see [package.json](package.json).
