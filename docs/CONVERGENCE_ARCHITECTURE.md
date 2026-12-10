# ASK × AgentKit Convergence Architecture (`v4.0.0`)

This document records the concrete architecture implemented for ASK v4.0.0, the alternatives considered and rejected, and the remaining technical limitations.

---

## 1. Resulting Architecture

ASK (public MIT repository `COCRUTV`) serves as the **unified control plane, supervision kernel, and orchestration engine**, while absorbing AgentKit's generic execution/communication/sync patterns natively in TypeScript/Node.js and supporting private/organization-specific AgentKit repositories as optional external profile packs (`--pack <dir>` / `externalKitPackPath`).

| Responsibility | Module(s) | Ownership |
|---|---|---|
| Control Plane, REST & SSE API (`/api/v1/*`) | `src/core/daemon.ts` | ASK Core (shared across VS Code, CLI, MCP, Android) |
| Persistent State & Atomic Locks | `src/core/stateStore.ts`, `src/core/lockEngine.ts` | SQLite WAL (`node:sqlite` + JSON fallback), `BEGIN IMMEDIATE` atomic fencing locks, Windows/WSL path separation |
| Multi-Provider Orchestration | `src/core/orchestrator.ts` | DAG validation, deterministic zero-LLM decomposition, bounded parallel scheduling, restart recovery, fallback, consolidation |
| 7-Axis Policy & Security Enforcer | `src/core/policyConfig.ts` | Global → Project → Mission merge, runtime sensitive-action gates, destructive Git hard-blocks, child env secret stripping |
| Execution Adapters | `src/core/providerAdapters.ts` | Official CLI adapters (`claude-code`, `codex-cli`, `gemini-cli`, `opencode-cli`) + `deterministic-local`, explicit `executionMode` (`real` / `simulated` / `deterministic`) |
| Git Isolation & Stacked PRs | `src/core/workspaceIsolation.ts` | Per-task Git worktrees (`ask/task/...`), write-scope locking, progressive integration onto `ask/mission/...`, stacked PR manifest |
| Qualification Loops | `src/core/qualificationLoop.ts` | Deterministic gates (`compile`, `test`, `lint`, `contract`, `functional`, `visual`) + independent `audit`, test-integrity anti-cheat guard, zero-progress escalation |
| Inter-Agent Peer Bus (`ask-peer/v1`) | `src/core/peerBus.ts` | Untrusted authority envelope, honest delivery stages (`modelReadConfirmed: false`), 10m sliding-window budget & 2m SHA-256 dedup, Git worktree metadata |
| Unified Install, Update & Profiles | `src/core/kitManager.ts`, `scripts/install-ask.{ps1,sh}` | Stable `~/.cocrutv/bin/` launchers, v3→v4 migration, built-in generic profiles (`minimal`, `standard`, `orchestration`, `review`), external AgentKit pack support |
| Honest Quotas & Forecasting | `src/providers/*`, `src/registry.ts`, `src/core/predictor.ts` | Explicit `verified` / `estimated` / `unknown` confidence, burn-rate forecasting |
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
