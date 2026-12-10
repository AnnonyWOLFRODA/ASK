# ASK — Agent Supervision Kernel (`v4.0.1`)

**ASK (Agent Supervision Kernel, historically COCRUTV)** is a local-first supervision, coordination, and multi-provider orchestration kernel for AI coding agents (**Claude Code**, **OpenAI Codex CLI**, **Gemini / Neon CLI**, **OpenCode CLI**, and **deterministic zero-LLM runners**).

Instead of acting as the manual relay between four independent agent terminals, you provide a global objective to ASK and let the daemon decompose tasks into a dependency DAG, dispatch work in parallel across providers inside isolated Git worktrees, enforce exit-criteria qualification loops, coordinate inter-agent messaging under strict trust boundaries, gate sensitive operations for human approval, and consolidate verified work onto a dedicated integration branch — without touching your checked-out branch.

---

## Core Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                          Clients (Single Source of Truth)               │
│  VS Code Extension (6 Tabs) · CLI (`ask`/`cocrutv`) · MCP (`ask-mcp`)   │
│  Android Companion App (HTTP/SSE `/api/v1/*`)                           │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ HTTP / SSE / SQLite WAL
┌───────────────────────────────────▼─────────────────────────────────────┐
│                 ASK Core Control Plane (`CocrutvDaemonServer`)          │
│  • MissionOrchestrator (DAG, parallel scheduler, recovery, fallback)    │
│  • PolicyConfig & PolicyEnforcer (Global → Project → Mission, secrets)  │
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
│  Claude Code CLI · OpenAI Codex CLI · Gemini CLI · OpenCode · Local     │
└─────────────────────────────────────────────────────────────────────────┘
```

See [docs/CONVERGENCE_ARCHITECTURE.md](docs/CONVERGENCE_ARCHITECTURE.md) for architecture decisions, rejected alternatives, and security boundaries.

---

## Key Capabilities

### 1. Multi-Provider Orchestration & 7-Axis Taxonomy
ASK explicitly separates **Provider** (`anthropic`, `openai`, `google`, `opencode`, `local`), **Execution Engine** (`claude-code`, `codex-cli`, `gemini-cli`, `opencode-cli`, `deterministic-local`), **Model** (`auto` or explicit — no hardcoded orchestrator model), **Effort** (`low`/`medium`/`high`/`max`), **Workflow Role** (`orchestrator`, `architect`, `implementer`, `tester`, `reviewer`, `auditor`, `integrator`), **Session**, and **Capabilities**.

- **Deterministic zero-LLM operations**: DAG cycle validation, topological sorting, multi-clause decomposition, Git worktree setup, compile/test/lint/contract gates, and stacked PR manifests run locally without spending LLM tokens.
- **Persistent & resumable**: Missions, tasks, artifacts, attempts, and approvals persist in SQLite WAL (`~/.cocrutv/state.db`). Restarting the daemon recovers interrupted tasks without re-executing already-completed work.
- **Detached daemon persistence**: VS Code prefers attaching to/spawning a detached background daemon so closing VS Code never aborts running missions.

### 2. Git Worktree Isolation & Anti-Collision Locks
- Parallel tasks execute on dedicated branches (`ask/task/...`) inside isolated Git worktrees with atomic SQLite fencing-token write-scope locks (`BEGIN IMMEDIATE`).
- Progressive integration merges verified task branches onto `ask/mission/...` and generates a stacked PR/MR manifest — **never running `git reset --hard`, `git clean -f`, deleting uncommitted work, or overwriting the user's branch**.
- Cross-OS lock path normalization separates Windows drive paths (`C:\...` / `/mnt/c/...`) from Linux-native WSL paths (`posix:/home/...`).

### 3. Autonomous Qualification Loops & Anti-Cheating Guards
- Deterministic exit criteria (`compile`, `test`, `lint`, `contract`, `functional`, `visual`) plus independent `audit` gates executed by an auditor distinct from the author.
- **Test-integrity guard**: snapshots test files before task execution and rejects qualification if tests were deleted, test counts dropped, or skip markers (`it.skip`, `test.skip`, `@pytest.mark.skip`, etc.) were introduced.
- **Zero-progress escalation**: hashes failure signatures across iterations and automatically escalates to a fallback provider/model or human arbitration when stuck.
- **Honest work lifecycle**: explicitly tracks `planned` → `implemented` → `tested` → `audited` → `integrated` → `published`.

### 4. Runtime-Enforced Security & Layered Policy
- Configuration layers: **Global** (`~/.cocrutv/ask.config.json`) → **Project** (`<repo>/.cocrutv/ask.config.json`) → **Mission override**.
- Sensitive actions (`git_push`, `merge_to_main`, `release_publish`, `destructive_fs`, `external_network_write`, `install_global`, `schema_migration`, `credential_access`) are **blocked at runtime** until explicitly approved by a human (CLI, VS Code, or REST API).
- Child agent environments are sanitized to strip API keys/tokens by default, and outbound reports/handoffs/peer messages are secret-redacted.

### 5. Honest Multi-Provider Quotas
Each quota window carries an explicit confidence level:
- **Verified**: official provider quota endpoints (Claude OAuth usage, Codex `app-server` rate limits, Copilot `/copilot_internal/user`, DeepSeek USD balance).
- **Estimated**: local spend telemetry against configured reference budgets (OpenCode/routatic SQLite, local direct API spend).
- **Unknown**: shown transparently as `Unknown` (never fabricated as `0%` or excluded silently) when a vendor does not expose a reliable quota endpoint or returns non-USD currency balances.

---

## Installation, Updates, Rollback & Uninstall

### Prerequisites
- **Node.js ≥ 20** (Node.js **22.5+** recommended for built-in `node:sqlite` WAL persistence; automatic JSON fallback on older Node 20).
- **Git** (for worktree isolation and progressive integration).
- Any official agent CLIs you wish to orchestrate (`claude`, `codex`, `gemini`, `opencode`).

### Option A — Install VS Code Extension from GitHub Release (Recommended)
1. Download `claude-opencode-usage-tracker-4.0.1.vsix` from the [GitHub Releases](https://github.com/AnnonyWOLFRODA/COCRUTV/releases) page (or check for updates via `ask update --check`).
2. Install it in VS Code:
   ```bash
   code --install-extension claude-opencode-usage-tracker-4.0.1.vsix --force
   ```
3. Open **ASK — Agent Supervision Kernel** from the status bar or Command Palette (`ASK: Open Agent Supervision Kernel`), then click **Settings → Install / Update Stable CLI & MCP Launchers** (or run the scripts below).

### Option B — Unified Source Install / Update (Windows PowerShell)
```powershell
# Clean install (builds extension/CLI/MCP, writes stable launchers to ~/.cocrutv/bin, migrates v3 config, runs doctor)
.\scripts\install-ask.ps1 -AddToUserPath -InstallVsix

# Coordinated update (preserves ~/.cocrutv/state.db, user config & backups; records previous version in manifest)
git pull
.\scripts\install-ask.ps1 -Update -InstallVsix

# Sync a project skill profile (or external AgentKit-compatible pack)
.\scripts\install-ask.ps1 -SkipBuild -Profile orchestration -TargetDir C:\path\to\project
.\scripts\install-ask.ps1 -SkipBuild -Profile custom -PackPath C:\path\to\external-pack -TargetDir C:\path\to\project

# Clean uninstall (removes launchers & manifest; preserves ~/.cocrutv/state.db and configs by default)
.\scripts\install-ask.ps1 -Uninstall
```

### Option C — Unified Source Install / Update (Linux / macOS / WSL)
> **Windows & WSL note:** Windows and WSL installations are intentionally kept separate (`%USERPROFILE%\.cocrutv` vs Linux `$HOME/.cocrutv`). Always install a Linux-native Node.js ≥ 20 inside WSL rather than mixing Windows/WSL binaries or paths.

```bash
# Clean install
./scripts/install-ask.sh --install-vsix

# Coordinated update (preserves user state & config)
git pull
./scripts/install-ask.sh --update --install-vsix

# Clean uninstall (preserves ~/.cocrutv data unless --purge-data is passed)
./scripts/install-ask.sh --uninstall
```

### Rollback
- **Workspace / Global hooks**: `ask integrate --rollback` restores the exact pre-change backup from `~/.cocrutv/backups/`.
- **ASK version**: check previous versions in `~/.cocrutv/install-manifest.json`, checkout the desired tag (`git checkout v3.0.0`), and re-run `ask update` (or install the previous `.vsix` via `code --install-extension`). User state in `state.db` is preserved across versions.

---

## Multi-Provider Configuration Example

Copy [assets/examples/ask.config.multi-provider.json](assets/examples/ask.config.multi-provider.json) to `~/.cocrutv/ask.config.json` (global) or `<repo>/.cocrutv/ask.config.json` (project override) to customize engines, preferred/fallback routing, effort levels, concurrency limits, retry budgets, Git worktree settings, and approval-gated sensitive actions without modifying any code.

Validate or inspect your active layered policy at any time:
```bash
ask policy show
ask policy validate
ask doctor
```

---

## Quick CLI & MCP Reference

```bash
# Diagnostics, updates & background daemon
ask doctor
ask update --check
ask daemon start --background
ask daemon status

# Intelligent planning, missions, dynamic DAG revision & human arbitrations
ask mission plan --objective "Evolve API v2 contract, update consumers in parallel, test and audit" --mode llm_assisted --engine claude-code
ask mission create --objective "Implement module A; implement module B; run independent audit" --start
ask mission revise <missionId> --reason "Add migration task" --add-task '{"id":"migrate","title":"Run migration","dependsOn":["task-1"]}'
ask mission list
ask mission status <missionId>
ask mission pause <missionId>
ask mission resume <missionId>
ask mission reassign <missionId> <taskId> --engine codex-cli --model auto --effort high
ask approval list
ask approval decide <approvalId> --decision approved --auto-resume

# Inter-agent peer bus (ask-peer/v1)
ask peers list
ask peers send --from lead --to backend --subject "API Contract" --body "Endpoint /v1/health ready"

# Profiles & hooks
ask kit profiles
ask kit sync --profile orchestration --target /path/to/repo
ask integrate --scope workspace --dry-run
ask integrate --scope workspace --apply
```

---

## Reproducible Isolated Demonstration

Never test orchestration against a production repository. Run the self-contained demo script against a fresh temporary Git repository and isolated `COCRUTV_HOME`:

```bash
npm run compile-tests

# Zero-LLM deterministic demo (works offline / in CI)
node scripts/demo-orchestration.js --mode deterministic

# Real multi-provider live demo (requires authenticated Claude Code CLI + Codex CLI)
node scripts/demo-orchestration.js --mode real
```

---

## Testing & Verification

```bash
npm run package      # Type-check + ESLint + production esbuild bundle
npm test             # Full unit & orchestration integration suite (node:test)
npm run test:vscode  # Real VS Code Extension Development Host E2E suite
npm run vsix         # Package clean .vsix artifact
```

---

## License

MIT — see [package.json](package.json).
