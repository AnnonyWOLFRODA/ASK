# ASK — Definitive Identity, Migration & Repository Rename Runbook

**ASK — Agent Supervision Kernel** is the definitive product identity (replacing legacy `COCRUTV` / `claude-usage-monitor` / `claude-opencode-usage-tracker` / `ProjetResurgence`).

This document inventories every renamed surface, documents temporary invisible compatibility aliases, explains the safe idempotent migration & rollback procedure, analyzes the exact impact of VS Code and Android identifier changes **before publication**, and provides the authorization-gated GitHub repository rename & release runbook.

---

## 1. Identity Surface Mapping (`COCRUTV` → `ASK`)

| Surface | Legacy Identity | Canonical ASK Identity | Status |
| --- | --- | --- | --- |
| **Product Name** | `COCRUTV` / `Claude & OpenCode Usage Monitor` | `ASK — Agent Supervision Kernel` | Updated |
| **VS Code Extension ID** | `ProjetResurgence.claude-opencode-usage-tracker` | `annonywolfroda.ask-agent-supervision-kernel` | Updated in `package.json` |
| **VS Code Commands** | `claude-usage-monitor.*` | `ask.*` (`ask.showPopup`, `ask.setNotificationProfile`, …) | Updated (+ silent aliases) |
| **VS Code Settings** | `claude-usage-monitor.*` | `ask.*` (`ask.notifications.profile`, `ask.providers.antigravity.enabled`, …) | Updated (+ silent fallback) |
| **VS Code SecretStorage** | `cocrutv.secret.*` | `ask.secret.*` | Updated (+ auto-copy migration) |
| **CLI Binaries** | `cocrutv`, `cocrutv-mcp` | `ask`, `ask-mcp` | Updated (+ temporary shims) |
| **MCP Server / Tools / URIs** | `cocrutv-mcp`, `cocrutv_*`, `cocrutv://` | `ask-mcp`, `ask_*`, `ask://` | Updated (+ silent normalization) |
| **MCP Config Entries** | `mcpServers.cocrutv`, `[mcp_servers.cocrutv]` | `mcpServers.ask`, `[mcp_servers.ask]` | Auto-upgraded by `ask integrate` (with backup) |
| **Data Directory** | `~/.cocrutv` | `~/.ask` | Safe idempotent migration via `ask migrate` / `ask install` |
| **Environment Variables** | `COCRUTV_HOME`, `COCRUTV_DAEMON_*`, `COCRUTV_INPROCESS_DAEMON` | `ASK_HOME`, `ASK_DAEMON_*`, `ASK_INPROCESS_DAEMON` | Updated (+ silent fallback) |
| **Workspace Kanban File** | `.cocrutv/kanban.md` | `.ask/kanban.md` | Updated (+ fallback read) |
| **VSIX Release Artifact** | `claude-opencode-usage-tracker-<ver>.vsix` | `ask-agent-supervision-kernel-<ver>.vsix` | Updated in `package.json` & CI |
| **Android App UI & Channels** | `COCRUTV Supervision`, `cocrutv_*` channels | `ASK Supervision`, `ask_*` channels | Updated |
| **Android `applicationId`** | `com.cocrutv.mobile` | Target: `com.ask.mobile` (see §4 before store publish) | Documented / gated |
| **GitHub Repository** | `AnnonyWOLFRODA/COCRUTV` | Target: `AnnonyWOLFRODA/ASK` (see §5 — requires explicit authorization) | Prepared / gated |

---

## 2. Temporary & Invisible Compatibility Aliases

All aliases below are **invisible in normal UI/CLI/MCP listings** (for example, `tools/list` and `resources/list` expose ONLY `ask_*` and `ask://`; VS Code Command Palette exposes ONLY `ASK: …`) and exist solely to avoid breaking existing user scripts, hooks, or settings during upgrades.

| Layer | Legacy Alias | Behavior | Planned Removal |
| --- | --- | --- | --- |
| **Env vars** | `COCRUTV_HOME`, `COCRUTV_DAEMON_HOST`, `COCRUTV_DAEMON_PORT`, `COCRUTV_DAEMON_TOKEN`, `COCRUTV_INPROCESS_DAEMON` | Read silently only when canonical `ASK_*` variable is unset. | Next major after `v5.0.0` (`v6.0.0`) |
| **Home directory** | `~/.cocrutv` | Read transparently if `~/.ask` does not yet exist; `ask migrate` / `ask install` copies non-destructively into `~/.ask`. | `v6.0.0` |
| **VS Code Settings** | `claude-usage-monitor.*` | Read silently when canonical `ask.*` key has not been explicitly set by the user. | `v6.0.0` |
| **VS Code Commands** | `claude-usage-monitor.*` | Registered programmatically (not contributed to Command Palette) forwarding directly to `ask.*`. | `v6.0.0` |
| **VS Code Secrets** | `cocrutv.secret.*` | Auto-copied to `ask.secret.*` on first read (note §4 caveat on extension ID change). | `v6.0.0` |
| **MCP Tools / URIs** | `cocrutv_*`, `cocrutv://` | Normalized silently to `ask_*` / `ask://` on dispatch; never advertised in `tools/list` or `resources/list`. | `v6.0.0` |
| **CLI Shims** | `~/.ask/bin/cocrutv`, `~/.ask/bin/cocrutv-mcp` | Generated alongside `ask` / `ask-mcp` so pre-existing hooks keep running until `ask integrate --apply` refreshes them. | `v6.0.0` |
| **GitHub Release Check** | `AnnonyWOLFRODA/COCRUTV` | Queried silently only if `AnnonyWOLFRODA/ASK` returns HTTP 404 (pre-rename period). | Once repo rename completes |

---

## 3. Safe, Idempotent Migration & Rollback Procedure

### Preview Migration (Dry-Run)
```bash
ask migrate --dry-run
```
Shows every file that will be copied from `~/.cocrutv` into `~/.ask` (`state.db`, `state.db-wal`, `state.db-shm`, `state.json`, `ask.config.json`, `config.json`, `backups/`, etc.) without modifying any file.

### Apply Migration (Non-Destructive & Idempotent)
```bash
ask migrate
ask update
ask integrate --scope workspace --dry-run   # preview MCP/hooks upgrade from cocrutv -> ask
ask integrate --scope workspace --apply     # creates automatic backup before upgrading
```

**Safety guarantees**:
- Existing files in `~/.ask` are **never overwritten** (`skippedFiles`).
- Ephemeral runtime files (`daemon-admin.token`, old `bin/` shims) are skipped and regenerated cleanly for `~/.ask`.
- A receipt `~/.ask/.migrated-from-cocrutv` records the migration timestamp and source path; subsequent invocations return `already_migrated` immediately (strictly idempotent).
- **The legacy `~/.cocrutv` directory is NEVER deleted automatically**, making rollback trivial.

### Rollback Procedure
1. **Rollback MCP/hooks integration**:
   ```bash
   ask integrate --backups
   ask integrate --rollback <backupId>
   ```
2. **Rollback data directory**: Stop the ASK daemon (`ask daemon stop`), set `ASK_HOME=~/.cocrutv` (or remove `~/.ask` after verifying `~/.cocrutv` is intact), and reinstall the previous VSIX (`v4.0.1`).

---

## 4. Impact Analysis: VS Code Extension ID & Android `applicationId`

### 4.1 VS Code Extension ID Change
- **Change**: `ProjetResurgence.claude-opencode-usage-tracker` → `annonywolfroda.ask-agent-supervision-kernel`
- **Consequences**:
  1. **Side-by-side duplicate risk**: VS Code treats a changed `publisher.name` as a completely new extension. Installing the new VSIX without uninstalling the old one would spawn two status-bar items and two extension instances.
     - *Mitigation*: `scripts/install-ask.ps1` and `scripts/install-ask.sh` automatically detect and run `code --uninstall-extension ProjetResurgence.claude-opencode-usage-tracker` before installing the new VSIX.
  2. **Settings preservation**: User/workspace `settings.json` entries under `claude-usage-monitor.*` remain readable automatically via `src/config.ts` silent fallback until migrated to `ask.*`.
  3. **`SecretStorage` & `globalState` partitioning**: VS Code isolates `context.secrets` and `context.globalState` strictly per extension ID. Tokens previously saved *only* inside VS Code `SecretStorage` (GitHub/Linear/Notion Kanban tokens entered via the old extension UI) cannot be read across different extension IDs and must be re-entered once after switching to `annonywolfroda.ask-agent-supervision-kernel`. Daemon data (`~/.ask/state.db`, quotas, missions, approvals, policies, decision audits) is stored outside VS Code and is **100% preserved**.
  4. **Visual Studio Marketplace**: Publishing under `annonywolfroda` requires a registered VS Marketplace publisher with ID `annonywolfroda` and an Azure DevOps PAT configured in repository secret `VSCE_PAT`. (GitHub Releases VSIX distribution works immediately without a Marketplace publisher.)

### 4.2 Android `applicationId` Change
- **Current**: `applicationId = "com.cocrutv.mobile"`, `namespace = "com.cocrutv.mobile"` (user-facing app name, widgets, and notification channels are already rebranded to `ASK Supervision` / `ask_*`).
- **Target**: `applicationId = "com.ask.mobile"` (or `io.github.annonywolfroda.ask` to guarantee global uniqueness on Google Play, since `com.ask.*` may collide with existing Play Store packages!).
- **Consequences BEFORE any store publication**:
  1. **No in-place upgrade**: Android treats a new `applicationId` as a separate app. Existing sideloaded installs of `com.cocrutv.mobile` will NOT update in-place; the user must uninstall the old APK and re-enter the daemon URL + Bearer token once.
  2. **Notification channels**: Android notification channels are now `ask_service`, `ask_intervention`, `ask_quota`, `ask_locks`.
  3. **Google Play Store**: Because the Android app has **not** been published to Google Play yet, switching `applicationId` to a reverse-domain unique ID (recommended: `io.github.annonywolfroda.ask`) **before** the first Play Store upload is safe and avoids permanent lock-in to `com.cocrutv.mobile`. Changing it *after* Play Store publication is impossible without creating a brand-new store listing.
  4. **Current decision**: `applicationId` is intentionally left untouched until explicit user authorization of the final reverse-domain Android ID (`io.github.annonywolfroda.ask` vs `com.ask.mobile`).

---

## 5. Authorization-Gated GitHub Rename & Publication Runbook

> **DO NOT execute the steps below without explicit user authorization.**

### Step A — Rename Remote GitHub Repository (`AnnonyWOLFRODA/COCRUTV` → `AnnonyWOLFRODA/ASK`)
GitHub automatically maintains HTTP/Git redirects from `AnnonyWOLFRODA/COCRUTV` to `AnnonyWOLFRODA/ASK` as long as no new repository named `COCRUTV` is created under the same account.

```bash
# 1. Verify current repository visibility & identity before renaming
gh repo view AnnonyWOLFRODA/COCRUTV --json name,visibility,isPrivate,url

# 2. Rename remote repository (requires explicit user approval)
gh repo rename ASK --repo AnnonyWOLFRODA/COCRUTV --yes

# 3. Update local Git remote URL
git remote set-url origin https://github.com/AnnonyWOLFRODA/ASK.git
git remote -v
```

### Step B — Bump Version, Merge & Publish Release (Proposed: `v5.0.0`)
Recommended semver: **`v5.0.0`** (major bump justified by the definitive product identity change, new VS Code extension ID, `~/.ask` canonical home, and hierarchical authorization/notification contract; alternatively `v4.1.0` if preferred).

```bash
# 1. Set final release version in package.json + CHANGELOG.md (e.g. 5.0.0)
# 2. Run full verification gates:
npm run package
npm run test:unit
npm run test:vscode
npm run vsix

# 3. Merge feature branch via PR to main, verify CI green
# 4. Tag & push to trigger .github/workflows/release.yml:
git tag -a v5.0.0 -m "ASK v5.0.0 — Definitive Identity, Hierarchical Notifications & Antigravity CLI"
git push origin v5.0.0
```

### Step C — Optional Store Publication (Only with Explicit User Authorization)
- **Visual Studio Marketplace**: Create publisher `annonywolfroda` at `https://marketplace.visualstudio.com/manage`, add `VSCE_PAT` repository secret → subsequent release tags publish automatically.
- **Android**: Confirm final `applicationId` (`io.github.annonywolfroda.ask`), refactor Kotlin package, sign release APK/AAB with keystore.
