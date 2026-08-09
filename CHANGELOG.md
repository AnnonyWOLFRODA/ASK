# Changelog

## 2.0.2 (2026-08-09)

- OpenCode Go cost-based quota tracking (5h/weekly/monthly rolling windows)
- Model pricing table for 17 models with cache factor estimation
- Combined status bar percentage (average of Claude + OpenCode)
- OpenCode tab shows cost bars ($X.XX / $Y limit)
- Cumulative tab shows combined quota bar

## 2.0.0 (2026-08-09)

- Forked from `YahyaShareef.claude-code-usage-tracker`
- Added routatic-proxy integration for OpenCode Go tracking
- Tabbed panel: Claude Pro / OpenCode / Cumulative / Mapping / Settings
- Editable model mappings with persistence
- Dual polling with independent caching and backoff

## 1.2.0 (upstream)

- Original Claude Pro usage tracker
