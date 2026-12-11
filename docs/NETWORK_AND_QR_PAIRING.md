# ASK Network Architecture, Scoped Tokens & QR Pairing

## 1. Simultaneous Multi-Interface Listening & Strict Host/Origin Validation

Instead of binding `127.0.0.1` alone and relying on an external `socat` relay to expose ASK over WireGuard, ASK binds multiple explicitly configured interfaces simultaneously inside one daemon process:

```bash
ask daemon start --background --bind-hosts 127.0.0.1,10.8.0.1 --port 4848
```

Or via `~/.ask/config.json` / environment variable `ASK_DAEMON_BIND_HOSTS=127.0.0.1,10.8.0.1` / VS Code setting `ask.daemon.bindHosts`:

- **Local clients (CLI, MCP, VS Code Remote SSH)**: connect directly to `127.0.0.1:4848`.
- **Android / VPN clients**: connect directly to `10.8.0.1:4848` over WireGuard (with UFW restricting `4848/tcp` to `wg0` only).
- **No implicit Internet exposure**: ASK refuses wildcard binds (`0.0.0.0` / `::`) unless explicitly forced via `ASK_ALLOW_WILDCARD_BIND=1`.
- **Strict per-listener `Host` & `Origin` validation (DNS rebinding & CSRF protection)**:
  - Each listener validates the HTTP `Host` header against **its own bound interface and port** unconditionally (even when a Bearer token is supplied):
    - On the `127.0.0.1` listener: only loopback `Host` values (`127.0.0.1`, `localhost`, `[::1]`, `10.0.2.2`) are accepted; `Host: 10.8.0.1:4848` or `Host: evil.example:4848` are rejected with `403 Forbidden origin or Host header`.
    - On the `10.8.0.1` listener: only `Host: 10.8.0.1` / `10.8.0.1:4848` is accepted; `Host: 127.0.0.1:4848` or `Host: evil.example:4848` are rejected with `403 Forbidden origin or Host header`.
  - Native HTTP clients (`curl`, ASK CLI, Android app) send **no `Origin` header** and are permitted when `Host` matches the bound listener.
  - Browser `Origin` headers are rejected with `403` except `vscode-webview://...`; `Origin: null` and `Sec-Fetch-Site: cross-site` are unconditionally rejected with `403`.

## 2. Source-IP-Independent Authentication & Loopback Relay Protection

Every sensitive endpoint enforces authentication **independently of source IP**:

| Scope | Capabilities | Loopback w/o token | Relayed (`X-Forwarded-For` / `socat` -> `127.0.0.1`) | VPN (`10.8.0.1`) |
| --- | --- | --- | --- | --- |
| `read` | Status, missions, approvals list, decisions, agents, quotas, Kanban | Allowed (direct local only, no proxy headers) | Blocked without token | Token required |
| `supervise` | Refresh, SSE stream, pause/resume/cancel mission, reassign task, ack alerts | Allowed (direct local only, no proxy headers) | Blocked without token | Token required |
| `approve` | Decide human arbitrations (`allowedActions` filter supported) | **Blocked (token required)** | **Blocked (token required)** | Token required |
| `admin` | Persistent mandates, scoped tokens, QR pairing, policy writes, reconcile, close, force-release locks | **Blocked (X-ASK-Admin-Token or admin token required)** | **Blocked (token required)** | Token required |

- Local CLI / VS Code authenticate transparently via the `0o600` `~/.ask/daemon-admin.token` file (which is never injected into child agent process environments).
- Peer / agent callers carrying `X-ASK-Actor: agent|peer` are unconditionally rejected with `403` on `approve` and `admin` endpoints.

## 3. Revocable Scoped API Tokens

Tokens are generated as `ask_<8hex>_<48hex>`, shown **once**, and stored exclusively as SHA-256 hashes in SQLite (`api_tokens`). They can carry expiration timestamps, scope limits (`read`, `supervise`, `approve`, `admin`), and optional `allowedActions` restrictions:

```bash
# Read + supervise only (Android never needs admin to consult missions)
ask token create --label "Android Pixel" --scopes read,supervise --days 30

# Scoped arbitration token limited to specific actions
ask token create --label "Android Approver" --scopes read,supervise,approve --actions git_push_work_branch,open_pr --days 14

# List and revoke instantly
ask token list
ask token revoke tok-12345678
```

## 4. Secure QR Pairing (`ask://pair?...`)

Generate a pairing URI (from CLI or VS Code Settings):

```bash
ask pair qr --url http://10.8.0.1:4848 --scopes read,supervise --label "Pixel WireGuard" --days 30
```

Produces a deep link:

```text
ask://pair?url=http%3A%2F%2F10.8.0.1%3A4848&token=ask_...&scopes=read%2Csupervise&label=Pixel+WireGuard&fp=<sha256-prefix>
```

### Security Study & Threat Model

1. **Transport**: `ask://pair` is designed for private encrypted VPN overlays (WireGuard, Tailscale) or TLS reverse proxies — never plain HTTP over the public Internet.
2. **Least privilege by default**: Pairing defaults to `read,supervise` (30-day TTL). Android does **not** need `admin` to view missions, quotas, or logs.
3. **One-time display & instant revocation**: Plaintext tokens are never persisted on the server; if a QR code or device is compromised, `ask token revoke <id>` invalidates it immediately.
4. **No secret leakage**: Plaintext tokens are **never** written to `~/.ask/daemon.log` (which is also created with `0600` permissions), and `ask_*` tokens are automatically redacted by `redactSecrets()` across logs, artifacts, and reports.
5. **Explicit boundary honesty**: Worktrees and hooks reduce accidental collisions and block known dangerous patterns inside ASK, but they are **not** a complete OS/kernel sandbox (use OS containers/VMs or provider-native sandboxes for untrusted code execution).

## 5. Primary Token Rotation & Post-v5.1.0 Log Remediation (Zero State Loss)

Rotating the primary `daemonToken` **never touches SQLite (`~/.ask/state.db`), active/historical missions, mandates, or individually revocable scoped `ask_*` pairing tokens**:

```bash
# Option A: Generate a fresh 64-hex-char static primary daemonToken in ~/.ask/config.json (0600)
ask daemon rotate-token

# Option B: Clear static daemonToken so loopback uses direct local auth (read/supervise) +
# ~/.ask/daemon-admin.token (approve/admin), and VPN clients use exclusively revocable scoped `ask_*` tokens
ask daemon rotate-token --clear

# Verify no active missions are executing, then restart cleanly (SQLite state & missions are preserved):
ask daemon status
ask daemon stop
ask daemon start --background --bind-hosts 127.0.0.1,10.8.0.1 --port 4848
```

> **Remediation when upgrading from v5.1.0**: v5.1.0 previously logged an auto-generated ephemeral Bearer token into `~/.ask/daemon.log`. Restarting the daemon on v5.1.1 immediately invalidates that ephemeral token (and rotates `~/.ask/daemon-admin.token`). To remove any historical plaintext lines from the old log file without touching SQLite:
>
> ```bash
> chmod 600 ~/.ask/daemon.log
> : > ~/.ask/daemon.log
> ```
>
> If any scoped device token (`ask_*`) also needs rotation, revoke only that device individually:
>
> ```bash
> ask token list
> ask token revoke <tokenId>
> ask pair qr --url http://10.8.0.1:4848 --scopes read,supervise --label "Pixel WireGuard"
> ```
