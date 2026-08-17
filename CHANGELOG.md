# Changelog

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
