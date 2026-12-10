# Changelog

## 4.0.0

### ASK × AgentKit Convergence & Multi-Provider Orchestration

- **Multi-provider orchestration engine (`MissionOrchestrator`).** Submit a global objective and delegate deterministic zero-LLM DAG decomposition, dependency-respecting parallel execution, targeted context injection, artifact handoffs, interruption/pause, crash/restart recovery without re-running completed tasks, automatic provider/model fallback, manual task reassignment, progressive consolidation, and human arbitration gates.
- **7-axis provider & model taxonomy (`policyConfig.ts`, `providerAdapters.ts`).** Explicitly separates Provider (`anthropic`, `openai`, `google`, `opencode`, `local`), Execution Engine (`claude-code`, `codex-cli`, `gemini-cli`, `opencode-cli`, `deterministic-local`), Model (`auto` or explicit — zero hardcoded orchestrator model), Effort (`low`/`medium`/`high`/`max`), Workflow Role, Session, and Capabilities. Layered configuration (`Global -> Project -> Mission`) with runtime-enforced security (`PolicyEnforcer`: secret environment stripping, secret redaction, write-scope verification, hard blocks on destructive Git commands, and human approval gates).
- **Git worktree isolation & progressive integration (`workspaceIsolation.ts`).** Parallel tasks run in dedicated Git worktrees (`ask/task/...`) with write-scope locks and merge progressively onto `ask/mission/...` with a stacked PR/MR manifest — never mutating or overwriting the user's checked-out branch.
- **Autonomous qualification loops & anti-cheating guards (`qualificationLoop.ts`).** Deterministic exit criteria (`compile`, `test`, `lint`, `contract`, `functional`, `visual`) plus independent `audit` gates distinct from the author. Detects test deletion, test count drops, and skip-marker insertion (`it.skip`, `test.skip`, `@pytest.mark.skip`, etc.), detects zero-progress loops via failure-signature hashing, and escalates to fallback models or human arbitration. Explicit lifecycle tracking distinguishes `planned`, `implemented`, `tested`, `audited`, `integrated`, and `published`.
- **Cross-platform inter-agent Peer Bus (`ask-peer/v1`).** Converged from AgentKit's peer trust boundary: enforces `authority: 'peer_agent_untrusted'`, honest delivery stages (`modelReadConfirmed: false`), sliding-window conversation budget & duplicate suppression, Git worktree metadata, and secret redaction across Claude Code, Codex, and other agents.
- **Honest quota reporting.** Introduces explicit `verified`, `estimated`, and `unknown` quota confidence badges. Fixes Codex CLI auto-detection to probe `--version` and bypass broken shims, fixes Moonshot CNY-vs-USD subtraction, stops fabricating Routatic reset timestamps, marks unmeasurable Copilot fallback sessions `unknown`, and excludes `unknown` windows from aggregate percentages.
- **Evolved VS Code extension (`ASK — Agent Supervision Kernel`).** Adds the **Missions** tab (mission composer, pending human arbitrations, live DAG progress, logs/artifacts, pause/resume/cancel/consolidate, inline task reassignment), Peer Bus visibility in **Agents**, Engine Health & Project Profile selector in **Settings**, Webview Content-Security-Policy, and allowlisted setting updates. Prefers a detached background daemon so closing VS Code does not stop running missions.
- **Unified installation, updates & AgentKit profile sync (`kitManager.ts`, `scripts/install-ask.ps1`, `scripts/install-ask.sh`).** Single reproducible `ask install` / `ask update` / `ask uninstall` lifecycle with stable `~/.cocrutv/bin/` launchers (`ask`, `cocrutv`, `ask-mcp`, `cocrutv-mcp`), legacy v3→v4 config migration, Windows/WSL path separation, built-in generic skill profiles (`minimal`, `standard`, `orchestration`, `review`), and optional external AgentKit-compatible profile packs (`--pack`).
- **Hardened core & clean VSIX packaging.** Atomic SQLite lock acquisition (`BEGIN IMMEDIATE`), Windows/WSL lock path separation, preserved GitHub Kanban issue labels, fixed `NODE_TEST_CONTEXT` env bleed into child test runners, fixed CLI boolean flag parsing, and strict `.vscodeignore` hygiene eliminating leaked `android/` and local workspace files from the `.vsix`.

## 3.1.0

- Agent Supervision Kernel (ASK) foundation: local HTTP/SSE daemon, SQLite state store, fencing-token file lock engine, MCP server (`cocrutv-mcp`), local/GitHub/Linear/Notion Kanban sync, deduplicated notification center, Copilot & Direct API providers, and safe workspace integration with backup/rollback.

## 3.0.0

- **Codex provider.** Quota and token totals for ChatGPT/Codex plans, read via
  `codex app-server` JSON-RPC (`account/rateLimits/read`, `account/usage/read`).
  The binary is auto-detected from `PATH`, the ChatGPT editor extension, or
  `~/.codex/bin`.
- **Per-provider detection and toggles.** Claude, Codex and routatic are each
  detected independently and can be switched off from the panel, the
  `Usage: Enable / Disable Providers` command, or settings.
- **The status-bar total now reflects connected providers only** — average,
  highest, or one figure per provider.
- **routatic no longer talks to the proxy.** Usage comes from its SQLite
  database directly, so history survives the proxy being stopped. Removed
  `claude-usage-monitor.routaticProxyUrl`; added `routaticDbPath` and
  configurable `routaticLimits.*` budgets.
- Fixed routatic request rows being dropped: `requests.id` is a TEXT uuid and
  was parsed as an integer, and CSV output was split on commas without quoting.

## 2.0.4

- Claude Pro + OpenCode Go tracking via routatic-proxy.
