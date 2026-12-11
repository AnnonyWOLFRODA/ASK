# Changelog

## 5.1.1

### Targeted Reliability & Security Hotfix (VPS Multi-Interface, Token Hygiene, HTTP 429 Backoff & Android Diagnostics)

- **Multi-interface `bindHosts` Host/Origin & loopback auth consistency (`src/core/daemon.ts`).**
  - Each HTTP listener now validates the incoming `Host` header strictly against its own bound interface and port unconditionally (even with a Bearer token): explicit non-loopback listeners (e.g. WireGuard `10.8.0.1:4848`) accept their legitimate `Host` header and native clients with no `Origin`, while rejecting DNS rebinding, wrong ports, cross-interface `Host` spoofing (`Host: 127.0.0.1:4848` on `10.8.0.1` and vice versa), `Origin: null`, unauthorized browser `Origin`, and `Sec-Fetch-Site: cross-site` with `403`.
  - Separated explicit static `daemonToken` from auto-generated non-loopback tokens so `--bind-hosts 127.0.0.1,10.8.0.1` preserves direct local `read`/`supervise` on `127.0.0.1` while strictly enforcing Bearer/scoped token authentication on `10.8.0.1` and keeping `approve`/`admin` strictly token-gated on all interfaces.
  - Rejected invalid Bearer/admin tokens on loopback with `401` instead of silently falling back to unauthenticated loopback.
- **Eliminated plaintext Bearer token leak in `daemon.log` & added zero-loss primary token rotation (`src/cli.ts`, `src/core/integrationManager.ts`, `docs/NETWORK_AND_QR_PAIRING.md`).**
  - Removed plaintext printing of auto-generated non-loopback Bearer tokens on daemon startup; `daemon.log` is opened with `0600` permissions and never receives secret tokens.
  - Added `ask daemon rotate-token [--clear] [--json]` to rotate or clear `~/.ask/config.json` (`0600`) without touching `~/.ask/state.db`, missions, or individually revocable scoped `ask_*` tokens.
- **HTTP 429 exponential backoff, `Retry-After`, shared cross-process cache & mutualized polling (`src/providers/claude.ts`, `src/providers/types.ts`, `src/registry.ts`, `src/core/daemon.ts`, `src/cli.ts`, `src/extension.ts`).**
  - Parsed upstream `Retry-After` headers (delta-seconds and HTTP-date) into typed `ProviderRateLimitError` (`telemetryOnly: true`), enforced cross-process SQLite `provider_poll_guard` cache TTL (120s) and exponential backoff (120s -> 30m cap), deduplicated repeated error log lines (max 1 per 10m), and preserved the last known snapshot with its real `fetchedAt`/`freshnessMs`.
  - Guaranteed that telemetry HTTP 429 rate limits are **never** treated as execution quota exhaustion (`100%`) or trigger false exhaustion alerts.
  - Mutualized VS Code polling through the detached daemon (`GET /api/v1/status` / `POST /api/v1/refresh`) to stop duplicate parallel requests to Anthropic.
- **Android pairing, EOF resilience & structured error diagnostics (`android/` v5.1.1, `versionCode = 4`).**
  - Added `Connection: close` + automatic single retry on transient `EOFException`/`ProtocolException` (`unexpected end of stream`) for idempotent REST calls, explicit `conn.responseCode` handling on SSE, and immediate `SupervisionService` reconnect (`ACTION_RELOAD_CONFIG`) when pairing credentials change.
  - Added `AskErrorClassifier` distinguishing `UNREACHABLE`, `TIMEOUT`, `HTTP_401_UNAUTHORIZED`, `TOKEN_EXPIRED_OR_REVOKED`, `HTTP_403_HOST_OR_ORIGIN`, `HTTP_403_INSUFFICIENT_SCOPE`, `SSE_ERROR`, `INVALID_PAIRING_URI`, and `STREAM_INTERRUPTED` with guaranteed redaction of `ask_*` and `Bearer` tokens.
  - Hardened `PairingUriParser.parseDetailed()` against line wraps and invalid URIs, persisting and displaying paired label & scopes cleanly in Settings.

## 5.1.0

### Industrial Maturation: Reliable Launchers, Persistent Mandates, Failure Taxonomy, Multi-Interface Scoped Auth, Agent Hygiene, Multi-Project Kanban & Mission-First UX

- **P0 — Self-healing launchers & CLI/MCP reliability (`kitManager.ts`, `cli.ts`, `mcpServerMain.ts`, `scripts/install-ask.sh`).**
  - Eliminated the v5.0.0 silent exit-0 bug where `.cjs` shims called `require()` on `require.main === module` bundles. POSIX (`ask`, `ask-mcp`) and Windows (`.cmd`) launchers now execute Node directly against the bundle with proper path-with-spaces quoting and NVM (`NVM_DIR` / `NVM_SYMLINK`) resolution; `.cjs` wrappers invoke exported `main()` / `startMcpServerMain()` directly.
  - Added `ask --version` / `ask version` (text & `--json`), non-zero exit code `2` + stderr message on unknown commands, and out-of-repo qualification of installed CLI & MCP launchers in space-containing directories.
- **P0 — Precise 10-category failure taxonomy, proof-backed reconciliation & clean mission closure (`orchestrator.ts`, `daemon.ts`, `cli.ts`, `mcp/server.ts`).**
  - Fixed false `"No available execution adapter"` escalations masking exit-code-1 and exit-code-0-unqualified failures; classifies every failure into `adapter_unavailable`, `invalid_command`, `process_failed`, `test_failed`, `invalid_contract`, `parse_error`, `timeout`, `quota_exhausted`, `interrupted`, or `execution_succeeded_unqualified`.
  - Added `reconcileExternalTask` (`ask mission reconcile`, `POST /api/v1/missions/:id/tasks/:taskId/reconcile`, MCP `ask_reconcile_task`) requiring verifiable Git commit SHAs, file artifact SHA-256 hashes, and/or passing verification commands (never falsifies DAG state).
  - Added `closeMission` (`ask mission close`, `POST /api/v1/missions/:id/close`, MCP `ask_close_mission`) for clean `abandoned`, `superseded`, or `partial_complete` closure while invalidating obsolete approvals.
- **P0 — Explicit persistent revocable mandates (`mandateManager.ts`, `stateStore.ts`, `orchestrator.ts`).**
  - Scoped by identity, role, granular action (`git_push_work_branch`, `open_pr`, `merge_to_dev`, `deploy_preprod`, `test_ephemeral_db`, `retry_reassign_task`), resources, repo, source/target branch, environment, preconditions, and optional duration; configurable dev-autonomy preset (`ask mandate preset-dev`), one-shot vs persistent approval (`--persist`), instant revocation (`ask mandate revoke`), and hard anti-privilege-escalation blocking delegation of `merge_to_main`, `deploy_prod`, `release_publish`, `credential_access`, `destructive_real_data`, and `destructive_fs`.
- **P1 — Rich human arbitrations & multi-interface scoped network security (`tokenManager.ts`, `daemon.ts`, `config.ts`, `docs/NETWORK_AND_QR_PAIRING.md`).**
  - Arbitrations surface exact action, initiator, authority, justification, repo/branch/env, affected resources, risks/consequences, alternatives, accept/reject effects, expiry, evidence logs, and clear action choices; manages `expired`, `superseded`, and `obsolete` lifecycles while guaranteeing internal agent/orchestrator decisions never notify humans.
  - Simultaneous multi-interface listening (`--bind-hosts 127.0.0.1,10.8.0.1` / `ASK_DAEMON_BIND_HOSTS` / `ask.daemon.bindHosts`) eliminates external `socat` relays, refuses implicit `0.0.0.0` wildcard exposure, enforces source-IP-independent auth on `approve`/`admin` (and rejects `X-Forwarded-For` loopback relays without a token), adds revocable SHA-256-hashed scoped tokens (`read`, `supervise`, `approve`, `admin`), and adds `ask pair qr` (`ask://pair?...`) pairing.
- **P1 — Agent detection hygiene, notification hysteresis & honest quotas (`agentCoordinator.ts`, `notificationHub.ts`, `daemon.ts`, `providers/antigravity.ts`, `registry.ts`).**
  - Strictly separates active live agents from paginated historical/disconnected/zombie sessions (`entityKind`, `isActive`, `allowedControls`, Linux `STAT=Z` zombie detection, PID-reuse archiving); refuses inapplicable Pause/Stop controls on zombies and history.
  - Deduplicates repeated Claude exhaustion forecasts via 15-minute cycle quantization, 20-minute hysteresis hold, in-place alert refresh (`updateCount`, `updatedAt`) with zero duplicate pushes, and automatic alert resolution (`resolvedAt`).
  - Explicitly distinguishes incompatible older Antigravity CLI (`< 1.5.22`, `availability: 'incompatible_version'`) from quota-capable versions (`>= 1.5.22`), exposes telemetry provenance & freshness, and prevents misleading cross-window averages (`aggregate.basis` & `incompatibleSkipped`).
- **P2 — Multi-repo / multi-GitHub-Projects Kanban, targeted integrations, safe updates & Mission-First UX (`remoteConnectors.ts`, `integrationManager.ts`, `sessionPopover.ts`, `android/`).**
  - Auto-discovers `.gitmodules` submodules + `githubRepos[]` + org/user GitHub Projects v2 (`githubProjects[]`) with pagination and canonical deduplication preserving per-project column metadata (`projectRefs[]`).
  - Uses stable `~/.ask/bin/` launchers in `planIntegration()`, supports `--targets`, and guards `ask update` / `ask daemon stop` against interrupting active missions.
  - Overhauled VS Code Webview and Android app (`io.github.annonywolfroda.ask` v5.1.0) into the 6-level Mission-First hierarchy with collapsible remembered sections, search/filters, pagination, Android `WindowInsetsCompat` system-bar safe areas, `ask://pair` deep-link pairing, and `ConnectivityManager` SSE network-change recovery.

## 5.0.0

### Definitive ASK Identity, Hierarchical Notifications, Antigravity CLI Qualification & Standalone CLI Bundle

- **Definitive product identity (`ASK — Agent Supervision Kernel`).**
  - Repository renamed to `AnnonyWOLFRODA/ASK`, VS Code extension ID canonicalized to `annonywolfroda.ask-agent-supervision-kernel`, Android `applicationId` adopted as `io.github.annonywolfroda.ask`, CLI/MCP canonicalized to `ask` / `ask-mcp` / `ask_*` / `ask://`, data directory canonicalized to `~/.ask`, and env vars canonicalized to `ASK_*`.
  - Safe, non-destructive, idempotent migration (`ask migrate [--dry-run]`, `migrateLegacyHomeDir()`) stops any running legacy daemon (`~/.cocrutv/daemon.json`), executes SQLite `PRAGMA wal_checkpoint(TRUNCATE)`, verifies `PRAGMA integrity_check` on `~/.ask/state.db`, preserves `~/.cocrutv` for instant rollback, and prevents dual-daemon duplicate notifications on startup.
  - Invisible temporary compatibility aliases documented in [docs/MIGRATION_AND_RENAME.md](docs/MIGRATION_AND_RENAME.md).
- **Hierarchical authorizations & notification profiles (`policyConfig.ts`, `orchestrator.ts`, `notificationHub.ts`, `stateStore.ts`, `daemon.ts`, `SupervisionService.kt`).**
  - Explicitly distinguishes `decidingAuthority` (`human | orchestrator | policy_engine`), `requestRecipient` (`human | orchestrator | agent`), `delegationScope`, `humanEscalation`, and `notificationPolicy`.
  - Enforces the hard invariant that requests routed exclusively to an orchestrator or another agent NEVER wake the user on Desktop, VS Code, `ntfy`, or Android — while logging every internal and human decision in a persistent SQLite `decision_audit` table (`ask decisions list`, `GET /api/v1/decisions`, MCP `ask_list_decisions`).
  - Adds configurable global & per-project notification profiles (`autonomous`, `balanced`, `debug`) via `ask notifications profile`, VS Code `ask.notifications.profile` / `ask.setNotificationProfile`, and `ask.config.json`. Under `autonomous`, only indispensable human approvals, unrecoverable blockers, critical events/quota exhaustion, and mission completions notify the user.
  - Enforces anti-privilege-escalation: delegated scopes can only narrow (never widen) user-granted rights, non-delegatable actions (`git_push`, `merge_to_main`, `release_publish`, `destructive_fs`, `credential_access`, `schema_migration`) always escalate to a human, nested delegation exceeding `maxDepth` or `allowedWriteScopes` escalates automatically, and peer/agent actors are rejected on human-only approvals.
  - Fixes the v4.0.1 double-notification issue between `AgentCoordinator` and `MissionOrchestrator`.
- **Google Antigravity CLI (`agy`) provider & adapter qualification (`providers/antigravity.ts`, `providerAdapters.ts`, `registry.ts`, `integrationManager.ts`).**
  - Adds official `AntigravityProvider` reading verified 5h/weekly quotas via `agy usage --json` (≥ v1.5.22) with honest `unknown` fallback on older CLIs.
  - Adds `AntigravityCliAdapter` (`antigravity-cli`) using official headless `agy --print --output-format json --mode plan|accept-edits --sandbox --model ... --effort ...`, session resume (`--conversation`), and pre-execution `denied_actions` reporting. Empirically live-qualified in WSL across all 9 axes.
- **MCP mission planning & resume tools + standalone Linux/VPS CLI tarball (`mcp/server.ts`, `scripts/package-cli-tarball.js`).**
  - Adds `ask_plan_mission` and `ask_resume_mission` MCP tools so Claude Code can create, plan, supervise, pause, and resume missions directly over MCP or CLI.
  - Publishes `ask-cli-5.0.0.tar.gz` (+ `.sha256`) alongside the VS Code `.vsix` for zero-VS-Code, zero-`npm-ci` installation on Ubuntu/Linux servers and WSL.
- **Distributed Workers Backlog Study (`docs/DISTRIBUTED_WORKERS_STUDY.md`).**
  - Architecture study (design-only, not implemented) covering remote Windows/WSL/Linux/macOS workers, mutual authentication, declared capabilities, distributed quota telemetry, local secret isolation, Git bundle/patch transport, crash/partition fencing, and zero-inbound network security.

## 4.0.1

### Security Boundary Hardening, Intelligent Planning & Qualification Fixes

- **Daemon HTTP privilege boundary (`daemon.ts`, `extension.ts`).** Every running daemon writes a per-process 32-byte `0o600` admin token (`~/.cocrutv/daemon-admin.token`, never inherited by child agent processes) and enforces `X-ASK-Admin-Token` / `Bearer` authentication on privileged human endpoints (`/api/v1/approvals/:id/decide`, `/api/v1/policy`, `/api/v1/kit/sync`, `/api/v1/missions/:id/revise`, `/api/v1/locks/release-all`, forced lock releases, agent approvals) even on default loopback. Explicitly rejects `X-ASK-Actor: peer|agent` with `403 Forbidden`, restricts `?token=` query auth strictly to SSE `/api/v1/events`, and exposes honest per-adapter security profiles at `GET /api/v1/security/profiles`.
- **Provider CLI execution hardening (`providerAdapters.ts`, `policyConfig.ts`).**
  - `ClaudeCodeAdapter`: enforces `--restricted --permission-prompts none` for read-only/auditor/reviewer/orchestrator roles and `--permission-mode acceptEdits --permission-prompts none` + default `--disallowedTools` blocking destructive Git & push operations for writable roles.
  - `CodexCliAdapter`: passes `-s read-only` / `-s workspace-write`, `-c approval_policy="never"` for non-interactive `codex exec`, and `-c sandbox_workspace_write.network_access=false` unless `external_network_write` is approved; parses JSON `error` / `turn.failed` events so real OpenAI quota exhaustion triggers automatic provider failover.
  - All adapters inject `GIT_CONFIG_COUNT` + `url.ask-push-blocked://.pushInsteadOf` blocking remote `git push` (including from indirect child scripts) unless `git_push` human approval is active.
  - `PolicyEnforcer.evaluateShellCommand()` blocks indirect wrapper bypasses (`bash -c`, `sh -c`, `pwsh -c`, `node -e`, `python -c`), cross-repo/branch/submodule Git commands, credential path reads, and `../../` traversal.
- **Scoped, expiring, single-use approvals (`orchestrator.ts`).** Approvals now carry a SHA-256 `scopeHash`, configurable `approvalTtlMs` expiration (default 30m), automatic expiry of stale requests, and single-use consumption (`consumedAt`) upon execution.
- **Intelligent LLM-assisted planning & dynamic mid-mission DAG revision (`orchestrator.ts`, `cli.ts`, `daemon.ts`).** Adds deterministic project inspection (`inspectProjectForPlanning`), predefined deterministic workflow presets (`standard_feature`, `contract_fanout`, `audit_only`), user-selectable orchestrator LLM planning (`planningMode: 'llm_assisted'` via `ask mission plan` / `POST /api/v1/missions/plan`) with automatic fallback, explicit `deterministic_mechanical` vs `delegated_agent` task execution kinds, and safe mid-mission DAG revision (`ask mission revise` / `POST /api/v1/missions/:id/revise`) refusing mutation of `completed`/`running`/`qualifying` tasks.
- **Worktree integrity, symlink/submodule guards & crash reconciliation (`workspaceIsolation.ts`, `orchestrator.ts`).**
  - Fixed critical v4.0.0 bug where `runGitSafe()` trimmed leading whitespace from `git status --porcelain`, truncating the first character of modified tracked file paths.
  - Added pre-commit quarantine checks for recursive symlink/Windows-junction escapes (`detectSymlinkEscapes`), unauthorized Git submodule pointer mutations without false positives on uninitialized worktree submodules (`detectSubmoduleViolations`), and user branch/WIP integrity (`verifyUserRepoUntouched`).
  - Added external worktree drift detection before resuming paused/failed tasks, idempotent branch merging, idempotent external result ingestion (`operationId`), and OS PID reconciliation + orphan lock cleanup on startup recovery.
  - Fixed VS Code mission launch (`POST /api/v1/missions` honoring both `start` and `autoStart`).
- **AgentKit pack & update improvements (`kitManager.ts`, `cli.ts`).** Fixed parent-directory symlink escape check in `validateSafeTargetPath()`, normalized external `agentkit.json` `profiles` arrays (`string[]` and `{ skills: string[] }`), pruned empty managed subdirectories & `.ask-kit-state.json` on `--clean`, and added live GitHub Releases update detection (`ask update --check` / `GET /api/v1/updates/check`).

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
