# Changelog

## [1.0.0] - 2026-12-02

### Added
- Sandboxed QuickJS WASM Code Mode MCP server (`execute` and `search_tools`) with Claude Code `$` / `$.pwsh` shell templates, async FS/Python helpers, and transactional `store` / `load` state.
- Lazy MCP gateway (`mcp-bridge.mjs`) with zero-spawn BM25 tool discovery over `mcp_config.json`, `codemode-mcp.json`, and cached schemas.
- Antigravity `code-mode` skill, routing rules (`rules/AGENTS.md`), and 12 self-contained verification tests (`npm test`).
- Dual-theme dark/light SVG savings charts (`assets/savings-dark.svg`, `assets/savings-light.svg`) with empirical 50-session benchmarks (`−24.9%` turns, `−12.6%` API-equivalent quota).
- Bilingual documentation (`README.md`, `README.en.md`) and `codemode-mcp.example.json`.
