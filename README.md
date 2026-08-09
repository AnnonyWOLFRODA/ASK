# COCRUTV — Claude + OpenCode Routatic Usage Tracker

VSCode extension that tracks **both** Claude Pro and OpenCode Go usage quotas in real-time, powered by [routatic-proxy](https://github.com/AgeOfEconomics/routatic-proxy).

## Features

- **Dual usage tracking** — Claude Pro quota (5h/7d windows) + OpenCode Go cost estimation (5h/weekly/monthly)
- **Combined status bar** — Shows average usage percentage across both services
- **Cost estimation** — Calculates OpenCode Go spend from proxy history using model pricing table
- **Model mapping editor** — View and edit Claude → OpenCode model mappings inline
- **Tabbed panel** — Claude Pro / OpenCode / Cumulative / Mapping / Settings tabs
- **Color-coded warnings** — Configurable warning (60%) and error (80%) thresholds

## Requirements

- VSCode 1.104+
- [routatic-proxy](https://github.com/AgeOfEconomics/routatic-proxy) v0.7.0+ running on `localhost:3445` (dashboard) / `localhost:3456` (proxy)
- Claude Pro subscription (OAuth token at `~/.claude/.credentials.json`)
- OpenCode Go subscription routed through routatic-proxy

## Installation

### From VSIX

1. Download `.vsix` from [Releases](https://github.com/AnnonyWOLFRODA/COCRUTV/releases)
2. `code --install-extension claude-opencode-usage-tracker-2.0.2.vsix`
3. Reload VSCode window

### From source

```bash
git clone https://github.com/AnnonyWOLFRODA/COCRUTV.git
cd COCRUTV
npm install
npm run compile
```

Then package with `vsce package` (requires Node 20+) or build VSIX manually.

## Configuration

| Setting | Default | Description |
|---|---|---|
| `routaticProxyUrl` | `http://127.0.0.1:3445` | routatic-proxy dashboard URL |
| `statusBar` | `5h` | Status bar display mode: `5h`, `7d`, `both` |
| `statusBarColorFrom` | `max` | Color source: `5h`, `7d`, `max` |
| `warningThreshold` | `60` | Warning color threshold (%) |
| `errorThreshold` | `80` | Error color threshold (%) |
| `clockFormat` | `auto` | Clock format: `auto`, `12h`, `24h` |
| `modelMappings` | `[]` | Custom Claude → OpenCode model mappings |

## How It Works

### Claude Pro

Reads OAuth token from `~/.claude/.credentials.json`, fetches quota data from `api.anthropic.com/api/oauth/usage`.

### OpenCode Go

Fetches request history from routatic-proxy dashboard API (`/api/history`), estimates cost per request using model pricing table:

```
cost = (input_tokens / 1M) × input_price × cache_factor + (output_tokens / 1M) × output_price
```

Cache factor: `0.15` (estimates ~98% cached reads at cached_read price, ~2% at regular input price).

Buckets costs into rolling windows:
- **5-Hour Rolling**: $12 limit
- **Weekly**: $30 limit
- **Monthly**: $60 limit

### Combined Percentage

Status bar shows: `(Claude_5h% + OpenCode_5h%) / 2`

## Model Pricing (per 1M tokens)

| Model | Input | Output | Cached Read |
|---|---|---|---|
| glm-5.2 / glm-5.1 | $1.40 | $4.40 | $0.26 |
| kimi-k3 | $3.00 | $15.00 | $0.30 |
| kimi-k2.7-code | $0.95 | $4.00 | $0.19 |
| kimi-k2.6 | $0.95 | $4.00 | $0.16 |
| qwen3.8-max | $2.00 | $6.00 | $0.25 |
| qwen3.7-max | $2.50 | $7.50 | $0.50 |
| qwen3.7-plus | $0.40 | $1.60 | $0.04 |
| deepseek-v4-pro | $0.435 | $0.87 | $0.003625 |
| deepseek-v4-flash | $0.14 | $0.28 | $0.0028 |
| grok-4.5 | $2.00 | $6.00 | $0.30 |
| gpt-5.6-luna | $0.20 | $1.20 | $0.02 |

*Full pricing table in `src/routaticClient.ts`*

## Commands

| Command | Description |
|---|---|
| `Claude Usage: Show Popup` | Open usage panel |
| `Claude Usage: Refresh` | Force refresh both APIs |
| `Claude Usage: Edit Mappings` | QuickPick editor for model mappings |

## Architecture

```
src/
├── extension.ts        — Entry point, dual polling, caching, commands
├── usageClient.ts      — Claude Pro OAuth API client
├── routaticClient.ts   — routatic-proxy API client + cost estimation
├── statusBar.ts        — Status bar with combined % + tooltip
├── sessionPopover.ts   — Tabbed WebviewPanel UI
└── types.ts            — TypeScript interfaces
```

## Development

```bash
npm run compile      # Type-check + lint + esbuild
npm run watch        # Watch mode
npx tsc --noEmit     # Type-check only
npx eslint src       # Lint only
```

## License

MIT
