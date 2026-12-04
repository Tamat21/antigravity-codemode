# Changelog

## [1.2.1] - 2026-12-05

### Fixed
- Added `maxChars` budget (`4500` default) and tightened per-tool `inputMaxChars` (`4000 -> 1200`) in `src/search.mjs` so `search_tools` folds overflow matches into 1-line summaries instead of dumping 10–24 KiB into spill files.
- Switched `formatValue()` in `src/sandbox.mjs` to compact `JSON.stringify(val)` for objects/arrays `>250` chars, cutting 25–40% indentation whitespace bloat and premature overflow spills.
- Added `~/.gemini/antigravity/mcp_config.json` to `McpBridge` `configSources` (`src/mcp-bridge.mjs`) alongside `~/.gemini/config/mcp_config.json` to eliminate config drift.
- Capped in-memory child stdout/stderr capture to `16 MiB` per stream in `src/tools-local.mjs` to prevent RAM spikes and timeout hangs on runaway command output.

## [1.2.0] - 2026-12-04

### Added
- Native `lang: "python"` (and optional `args: string[]`) mode on `execute` (`src/sandbox.mjs`, `src/server.mjs`): runs raw Python directly via UTF-8 stdin (`PYTHONUTF8=1`) without QuickJS WASM or `String.raw` JS template escaping, eliminating `SyntaxError` failures on backticks and `${...}` and returning clean raw stdout without JSON double-escaping.
- Added Test 13 in `test/verify.mjs` covering raw backticks, `${...}`, Windows backslashes, Unicode `sys.argv`, and nonzero exit codes in `lang: "python"` mode (13/13 tests pass).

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
