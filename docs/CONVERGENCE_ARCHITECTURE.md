# ASK × AgentKit Convergence Architecture

This document records the concrete architecture implemented for **ASK — Agent Supervision Kernel**, the explicit security boundaries per execution adapter, the alternatives considered and rejected, and the remaining technical limitations.

---

## 1. Resulting Architecture

**ASK** (public MIT repository, target slug `AnnonyWOLFRODA/ASK`) serves as the **unified control plane, supervision kernel, and orchestration engine**, while absorbing AgentKit's generic execution/communication/sync patterns natively in TypeScript/Node.js and supporting private/organization-specific AgentKit repositories as optional external profile packs (`--pack <dir>` / `externalKitPackPath`).

| Responsibility | Module(s) | Ownership |
|---|---|---|
| Control Plane, REST & SSE API (`/api/v1/*`) | `src/core/daemon.ts` | ASK Core (shared across VS Code, CLI, MCP, Android) |
| Persistent State, Decision Audit & Atomic Locks | `src/core/stateStore.ts`, `src/core/lockEngine.ts` | SQLite WAL (`node:sqlite` + JSON fallback), `decision_audit` table, `BEGIN IMMEDIATE` atomic fencing locks, Windows/WSL path separation |
| Hierarchical Authorizations & Notifications | `src/core/policyConfig.ts`, `src/core/notificationHub.ts`, `src/core/orchestrator.ts` | Explicit authority/recipient/delegation/escalation routing, `autonomous | balanced | debug` profiles, zero human pings on internal routing |
| Multi-Provider Orchestration | `src/core/orchestrator.ts` | DAG validation, deterministic zero-LLM decomposition, bounded parallel scheduling, restart recovery, fallback, consolidation |
| 7-Axis Policy & Security Enforcer | `src/core/policyConfig.ts` | Global → Project → Mission merge, runtime sensitive-action gates, destructive Git hard-blocks, child env secret stripping |
| Execution Adapters | `src/core/providerAdapters.ts` | Official CLI adapters (`claude-code`, `codex-cli`, `antigravity-cli`, `gemini-cli`, `opencode-cli`) + `deterministic-local`, explicit `executionMode` (`real` / `simulated` / `deterministic`) |
| Git Isolation & Stacked PRs | `src/core/workspaceIsolation.ts` | Per-task Git worktrees (`ask/task/...`), write-scope locking, progressive integration onto `ask/mission/...`, stacked PR manifest |
| Qualification Loops | `src/core/qualificationLoop.ts` | Deterministic gates (`compile`, `test`, `lint`, `contract`, `functional`, `visual`) + independent `audit`, test-integrity anti-cheat guard, zero-progress escalation |
| Inter-Agent Peer Bus (`ask-peer/v1`) | `src/core/peerBus.ts` | Untrusted authority envelope, honest delivery stages (`modelReadConfirmed: false`), 10m sliding-window budget & 2m SHA-256 dedup, Git worktree metadata |
| Unified Install, Migration, Update & Profiles | `src/core/kitManager.ts`, `src/core/config.ts`, `scripts/install-ask.{ps1,sh}` | Safe `~/.cocrutv` → `~/.ask` migration, stable `~/.ask/bin/` launchers, built-in generic profiles (`minimal`, `standard`, `orchestration`, `review`), external AgentKit pack support |
| Honest Quotas & Forecasting | `src/providers/*`, `src/registry.ts`, `src/core/predictor.ts` | Explicit `verified` (Claude, Codex, Antigravity `agy usage --json`, Copilot, DeepSeek) / `estimated` / `unknown` confidence, burn-rate forecasting |
| Clients | `src/extension.ts`, `src/sessionPopover.ts`, `src/cli.ts`, `src/mcp/server.ts`, `android/` | Single shared SQLite/Daemon source of truth; VS Code prefers detached daemon |

---

## 2. Alternatives Evaluated & Rejected

1. **Physical monorepo merge of public `COCRUTV` (MIT) and private external AgentKit repositories** — *Rejected.* Merging would either expose private organization-specific skills/workflows publicly or force the public ASK engine private. Modular convergence keeps ASK 100% generic and open while supporting any external AgentKit pack via `--pack <dir>`.
2. **Keeping a Python runtime dependency inside ASK for AgentKit sync/peer scripts** — *Rejected.* Requiring synchronized Node.js + Python environments across Windows/WSL/Linux increases installation drift. Porting the deterministic SHA-256 sync engine and peer trust-boundary/budget engine directly into ASK's TypeScript core yields a single zero-external-runtime Node.js bundle.
3. **Hardcoding a single "orchestrator" LLM model (e.g., Fable)** — *Rejected.* Hardcoding ties orchestration to one provider's availability and subscription limits. All routing defaults use `model: "auto"` with configurable preferred/fallback chains across providers, and deterministic operations avoid LLM calls altogether.
4. **In-process-only daemon coupled to VS Code's lifecycle** — *Rejected.* Closing VS Code would kill active orchestrated missions. VS Code now attaches to or spawns a detached Node background daemon (using real `node` or `ELECTRON_RUN_AS_NODE=1`) and delegates mission execution over loopback HTTP, leaving running missions alive when VS Code exits.
5. **Running agents directly on the user's checked-out branch** — *Rejected.* Concurrent tasks risk clobbering uncommitted user work or each other. Parallel tasks execute in isolated Git worktrees and merge progressively onto `ask/mission/...`.

---

## 3. Remaining Limitations & Known Risks

- **WSL Node.js runtime requirement**: ASK requires Node.js ≥ 20 (≥ 22.5 recommended for native `node:sqlite`). WSL distributions shipping older system Node (e.g. Ubuntu's default `v12.x`) must install a Linux-native Node 22+ (via `nvm` or NodeSource) before running `scripts/install-ask.sh` inside WSL.
- **Visual Studio Marketplace direct publishing**: Requires an Azure DevOps Publisher account and Personal Access Token (`VSCE_PAT`). The release CI workflow automatically publishes to Marketplace once `secrets.VSCE_PAT` is configured; until then, the GitHub Release `.vsix` is the complete installable distribution.
- **Provider CLI output evolution**: `ClaudeCodeAdapter` and `CodexCliAdapter` invoke official non-interactive CLI interfaces (`claude -p --output-format json`, `codex exec --json`). Future upstream CLI flag changes may require updating adapter flags (covered by `ask doctor` and adapter unit tests).
- **Unmeasurable provider quotas**: Providers without official quota endpoints (e.g., direct API vendors without balance APIs, non-USD Moonshot CNY balances, Copilot token-exchange fallback sessions, local Routatic spend) are explicitly reported as `estimated` or `unknown` rather than fabricated percentages.
- **Visual verification criterion**: The `visual` qualification gate executes a user-configured verification command (e.g., Playwright screenshot diff); ASK does not bundle a headless browser runtime itself.
- **Android companion app**: The `android/` Kotlin app was intentionally left intact for `/api/v1/*` backward compatibility and was not rebuilt in this release cycle (new `/api/v1/missions*` and `/api/v1/approvals*` endpoints are ready for future Android UI consumption).

---

## 4. Adapter Security Boundaries Matrix (`v4.0.1`)

ASK strictly distinguishes **pre-execution enforcement** (prevented before/during process execution), **post-execution detection** (quarantined before commit/integration, NOT prevention), and **non-enforceable limits** (constraints that require an external OS container/VM or firewall). The same matrix is exposed live at `GET /api/v1/security/profiles`.

| Engine / Layer | Pre-Execution Enforced | Post-Execution Detected (Pre-Commit Quarantine) | Non-Enforceable Limits (Without OS Container/VM) |
|---|---|---|---|
| **ASK Daemon HTTP** | Per-process `0o600` `daemon-admin.token` required on privileged endpoints even on loopback; `X-ASK-Actor: peer\|agent` hard-rejected (`403`); `?token=` restricted to SSE; `Origin` CSRF guard; approvals scoped by SHA-256 `scopeHash`, TTL-expiring, single-use | Audit trail in SQLite (`state.db`) | Any host process running as the same OS user with filesystem read access to `~/.cocrutv/daemon-admin.token` (outside sanitized agent envs) can read the token unless isolated by OS user/container |
| **`claude-code`** | Sanitized child env (strips non-Anthropic secrets & ASK admin token); `GIT_CONFIG_COUNT` push block; `--restricted --permission-prompts none` for read-only/auditor/reviewer/orchestrator roles; `--disallowedTools` + `--permission-prompts none` for writable roles | `verifyWriteScopes()`, recursive `detectSymlinkEscapes()`, `detectSubmoduleViolations()`, `verifyUserRepoUntouched()` | Writable sessions with `Bash` run under the host OS user: indirect scripts could read user-readable `$HOME` files (including `~/.claude/.credentials.json` required by Claude OAuth) or unset `GIT_CONFIG_COUNT`; outbound HTTPS to `api.anthropic.com` is required |
| **`codex-cli`** | OS-level Codex sandbox (`-s read-only` or `-s workspace-write`), `-c sandbox_workspace_write.network_access=false`, `-c approval_policy="never"`, sanitized child env, `GIT_CONFIG_COUNT` push block | `verifyWriteScopes()`, recursive `detectSymlinkEscapes()`, `detectSubmoduleViolations()`, `verifyUserRepoUntouched()` | `workspace-write` confines writes to workspace/tmp but is NOT a read-chroot; user-readable files outside the worktree remain readable unless externally containerized; CLI requires `~/.codex/auth.json` and OpenAI API access |
| **`antigravity-cli`** | Official `agy --print --output-format json` with `--mode plan` (read-only/auditor/reviewer/orchestrator) or `--mode accept-edits --sandbox` (writable); pre-execution `denied_actions` block for unauthorized shell/outside-worktree commands; sanitized child env; `GIT_CONFIG_COUNT` push block | `verifyWriteScopes()`, recursive `detectSymlinkEscapes()`, `detectSubmoduleViolations()`, `verifyUserRepoUntouched()` | Sandbox relies on Antigravity CLI's built-in mode/sandbox policy and requires `~/.gemini/antigravity-cli/antigravity-oauth-token` + outbound Google API access; on Windows host `agy` must be installed separately from WSL |
| **`deterministic-local`** | `PolicyEnforcer.evaluateShellCommand()` blocks destructive Git, indirect wrappers (`bash -c`, `node -e`, `pwsh -c`, `python -c`), cross-repo/branch/submodule Git ops, credential path reads, and `../../` traversal; sanitized env strips all API/ASK tokens; `GIT_CONFIG_COUNT` push block | `verifyWriteScopes()`, recursive `detectSymlinkEscapes()`, `detectSubmoduleViolations()`, `verifyUserRepoUntouched()` | Pre-existing repository scripts invoked by e.g. `npm test` execute with host OS user privileges unless wrapped in a container/VM |
| **`gemini-cli` / `opencode-cli` / `generic-cli`** | Sanitized child env; `GIT_CONFIG_COUNT` push block; ASK runtime `PolicyEnforcer` gates on declared `sensitiveActions` | `verifyWriteScopes()`, recursive `detectSymlinkEscapes()`, `detectSubmoduleViolations()`, `verifyUserRepoUntouched()` | Upstream CLI permission model only; child shell commands run under host user permissions without an external OS container/VM |

---

## 5. Production Readiness Prerequisites (Complex Monorepos & Sensitive Repositories)

Before running ASK autonomously on a sensitive production monorepo (with Git submodules, private AgentKit packs, or production credentials):

1. **OS Container / DevContainer Isolation** for writable sessions if repository scripts or agents must not have read access to host `$HOME` credentials (`~/.ssh`, `~/.aws`, cloud tokens).
2. **Separate Service/Bot Git Identity & Branch Protection** on the remote Git host (`main`/release branches protected against direct push; CI required checks enforced server-side).
3. **Explicit Project Policy (`<repo>/.cocrutv/ask.config.json`)** defining `writeScopes` per component, `approvalTtlMs`, `humanApprovalActions` (always keeping `git_push`, `merge_to_main`, `release_publish`, `schema_migration`, `credential_access` gated), and `externalKitPackPath` pointing to the local clone of the private pack (kept outside the public ASK repo).
4. **Linux/WSL Node.js ≥ 22.5** when operating inside WSL (do not share `~/.cocrutv` between Windows and WSL).
5. **Protected Submodules & Verified Dry-Run**: run `ask mission plan --dry-run` (or inspect generated DAG) and `ask doctor` before launching writable missions on repositories with pinned Git submodules.
