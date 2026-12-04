# Changelog

## [1.1.0] - 2026-12-04

### Changed
- Lowered `search_tools` default `limit` from `15` to `6` (`src/search.mjs`, `src/server.mjs`) to cut 10–15 KiB signature spills on routine lookups (previously truncated on >50% of calls).
- Tightened `execute` default `maxOutputChars` from `8000` to `5000` (`src/sandbox.mjs`, `src/server.mjs`) to curb early-turn context bloat and lifetime cache growth.
- Added an actionable 60s-timeout recovery hint in `src/sandbox.mjs` directing long installs, builds, and suites (`>45s`) to higher `timeoutMs` or `run_command`.

## [1.0.0] - 2026-12-02

### Added
- Sandboxed QuickJS WASM Code Mode MCP server (`execute` and `search_tools`) with Claude Code `$` / `$.pwsh` shell templates, async FS/Python helpers, and transactional `store` / `load` state.
- Lazy MCP gateway (`mcp-bridge.mjs`) with zero-spawn BM25 tool discovery over `mcp_config.json`, `codemode-mcp.json`, and cached schemas.
- Antigravity `code-mode` skill, routing rules (`rules/AGENTS.md`), and 12 self-contained verification tests (`npm test`).
- Dual-theme dark/light SVG savings charts (`assets/savings-dark.svg`, `assets/savings-light.svg`) with empirical 50-session benchmarks (`−24.9%` turns, `−12.6%` API-equivalent quota).
- Bilingual documentation (`README.md`, `README.en.md`) and `codemode-mcp.example.json`.
