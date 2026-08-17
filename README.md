# AI Usage Tracker — Claude · Codex · OpenCode

A status-bar quota monitor for every coding agent you have connected on this
machine. Each provider is detected independently, can be switched off, and only
the connected ones count towards the number in the bottom-right corner.

## Providers

| Provider | Source of truth | Detected when |
|---|---|---|
| **Claude** (Pro / Max) | `https://api.anthropic.com/api/oauth/usage` with the Claude Code OAuth token | `~/.claude/.credentials.json` exists (or the macOS Keychain entry `Claude Code-credentials`) |
| **Codex** (ChatGPT plans) | `codex app-server` JSON-RPC: `account/rateLimits/read` + `account/usage/read` | a `codex` binary is found **and** `~/.codex/auth.json` exists |
| **OpenCode Go** (routatic) | the routatic-proxy SQLite database, read directly | `~/.local/share/routatic-proxy/data.db` exists, or a `routatic-proxy` binary is on `PATH` |

### Why Codex goes through the binary

The ChatGPT backend that serves Codex quota sits behind bot protection — a plain
HTTPS request with a valid bearer token gets a `403` challenge page. The Codex
binary is the only client that gets through, so the extension drives it over
stdio (`codex app-server`), asks the two account questions, and shuts it down.
The binary is looked up on `PATH`, then inside the ChatGPT editor extension
(`openai.chatgpt-*/bin/*/codex`), then `~/.codex/bin`; override it with
`claude-usage-monitor.codexPath`.

### Why routatic no longer uses the proxy

Usage is read straight from routatic's SQLite database with `sqlite3 -readonly
-json`. The proxy's HTTP dashboard (`/api/metrics`, `/api/history`,
`/api/perf/models`) is not called at all any more: it only answers while the
proxy process is up, so history used to disappear from the panel whenever the
proxy was stopped. Per-model request counts and p50/p99 latency are now computed
locally from the same rows. `sqlite3` must be on `PATH`.

routatic's usage is a **cost estimate**, not a quota the vendor reports, so its
percentage is spend against the budgets under
`claude-usage-monitor.routaticLimits.*`.

## The status-bar total

The number is an aggregate over providers that are **detected, enabled and
holding data**. Connect or disable one and the total changes accordingly.

- `claude-usage-monitor.statusBarAggregate` — `average` (default), `max`, or
  `perProvider` (shows `CL 21% · CX 60%` instead of one figure).
- `claude-usage-monitor.statusBarColorFrom` — which window each provider
  contributes: its short (rolling) window, its long (weekly/monthly) window, or
  whichever is highest. Providers that only publish one window fall back to it.
- The countdown appended to the bar is the soonest reset among the windows
  selected by `claude-usage-monitor.statusBar`.

When nothing is connected the bar reads `No data`; when every detected provider
is switched off it reads `Off`.

## Commands

| Command | Does |
|---|---|
| `Usage: Show Panel` | Opens the panel — one tab per connected provider, plus Combined, Providers, Mapping and Settings |
| `Usage: Refresh` | Drops the cache, re-detects and re-polls |
| `Usage: Enable / Disable Providers` | Multi-select toggle for what counts |
| `Usage: Edit Model Mappings` | Claude → OpenCode model equivalence table |

## Build

```bash
npm install
npm run package     # type-check + production bundle into dist/
npm run vsix        # package a .vsix
```

Polling is every 2 minutes while the window is focused, backing off to 4/8/16
minutes after consecutive failures, and pausing entirely when the window loses
focus. A failing provider keeps its last snapshot rather than blanking the bar.
