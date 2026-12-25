# Changelog

## [1.4.1] - 2026-12-25

### Fixed
- **Safe `defaultCwd` fallback (`src/server.mjs`, `src/tools-local.mjs`, `src/mcp-bridge.mjs`)**: when Antigravity starts the MCP server inside `${PLUGIN_ROOT}` with no active workspace (`roots/list` empty), `defaultCwd` now falls back to `~/.gemini/antigravity/scratch` (or `os.homedir()` / `os.tmpdir()`) instead of `${PLUGIN_ROOT}` — preventing relative file writes and downstream MCP child servers from polluting the plugin folder, and stopping redundant `roots/list` RPC checks on every `execute()` call.
- **QuickJS block isolation for `const tools = ...` (`src/sandbox.mjs`)**: user code is wrapped in a `{ ... \n}` block so declaring `const tools = await searchTools(...)` cleanly shadows the outer sandbox parameter instead of throwing `SyntaxError: invalid redefinition of parameter name`, while preserving line-1 alignment and trailing `//` comments.
- **`McpBridge` config/cache `mtime` hot-reload (`src/mcp-bridge.mjs`)**: `listServers()`, `getAllIndexedTools()`, `connect()`, and `getDynamicTools()` check config and cache `mtime` via `statSync` and reload automatically when `codemode-mcp.json` or cached schemas change — no Antigravity restart needed, while preserving already-connected servers.
- **Eliminated false `timeoutHint` (`src/sandbox.mjs`)**: non-zero Python exits whose own `stderr` contains `"timed out"` (e.g. an inner `subprocess`/`urllib` timeout well under `timeoutMs`) no longer append the misleading `pass a higher timeoutMs` hint; JS timeout hints now match actual deadline timeouts.

### Improved (Higher Inline Budgets, Fewer Follow-Up Spill Turns)
- Raised `DEFAULT_MAX_OUTPUT_CHARS` from `5,000` → **`9,200`** with a **`9,600`-byte UTF-8 host-safe ceiling** in default mode so ASCII and Cyrillic outputs return maximally inline without tripping Antigravity's `10 KB` host middle-truncation cliff.
- Raised `MAX_OUTPUT_CHARS_CAP` from `24,000` → **`32,000`** and removed hard `maximum` constraints on `maxOutputChars` / `timeoutMs` from the JSON Schema (clamping silently in code instead of wasting turns on schema validation errors).
- Raised default `maxChars` in `digest.mjs` (`4,500` → `8,000`) and `search_tools` (`4,500` → `8,500`), bumped default `search_tools` `limit` (`6` → `10`), and enforced a hard `9,400`-byte UTF-8 ceiling on `formatSearchReport()` so `detail: "summary"` and `detail: "full"` never trip Antigravity's `10 KB` host truncation cliff.
- Added Tests 21–25 in `test/verify.mjs` (`25/25` tests pass).

## [1.4.0] - 2026-12-09

### Added & Improved (adapted from `QwinkleTee/fastsh` v1.4, MIT)
- **Zero-count false-positive guard (`src/digest.mjs`)**: `containsKeywordOutsideZeroCount()` prevents strings like `0 errors`, `0 failed`, `Errors: 0`, and `failed=0` from being misclassified as errors/warnings while still flagging non-zero counts (`10 failed`).
- **Passing-test & build-chatter folding (`src/digest.mjs`)**: `compactLog()` automatically folds multi-line passing test runs (`pytest`, `go test`, `cargo test`, `jest`/`vitest`, `✓ `) and build chatter (`Compiling ...`, `Downloading ...`, `Checking ...`) — cutting test/build log size by **63.6%–90.0%** vs `v1.3.0` while keeping 100% of failures.
- **Error-over-warning diagnostic priority (`src/digest.mjs`)**: when a log exceeds `maxChars`, hard error blocks (with 1-line pre-context and up to 5 stack continuation lines) are allocated budget before warnings so hundreds of compiler warnings cannot crowd out a fatal error.
- **Markdown breadcrumbs, boilerplate demotion & identifier splitting (`src/digest.mjs`)**: `find` and `query` drill-downs include `H1 > H2 > H3` heading breadcrumbs, split chunks cleanly on Markdown headings, expand camelCase/snake_case query terms, and demote boilerplate sections (`Trait Implementations`, `Blanket Implementations`, `References`) in structural maps.
- **JSON-LD & `<meta>` HTML fallback (`src/digest.mjs`)**: `htmlToMarkdown()` extracts `headline`, `articleBody`, and `description` from `<script type="application/ld+json">` (depth-bounded) and OpenGraph/meta tags when stripped HTML is thin (JS-rendered SPA pages).
- **Hardened IPv6 SSRF, fail-closed DNS, atomic cache writes & bounded GC (`src/web.mjs`, `src/sandbox.mjs`, `src/tools-local.mjs`)**: blocks hex IPv4-mapped (`::ffff:a9fe:a9fe`), NAT64 (`64:ff9b::/96`), Teredo (`2001::/32`), 6to4 (`2002::/16`), site-local (`fec0::/10`), and benchmarking (`198.18.0.0/15`) ranges; fails closed on DNS lookup failures; writes web cache atomically via temp+rename; and adds shared 24h / 64 MiB GC (`gcDirectoryFiles`) for both web cache and overflow temp files.
- Added Tests 18–20 in `test/verify.mjs` (`20/20` tests pass) and refreshed empirical savings across **86 sessions / 17 days** (`1,783` turns saved, `282.5M` cache + `5.93M` input + `1.83M` output, `85` live `smart-distilled` hits).

## [1.3.0] - 2026-12-07

### Added
- **Smart Web & Log Distiller (`src/digest.mjs`, `src/web.mjs`)**, adapted for cross-platform Node.js 22 from [QwinkleTee/fastsh](https://github.com/QwinkleTee/fastsh) (MIT):
  - `fetchDigest(url, opts?)`: zero-dependency HTTP/HTTPS fetcher with 1-hour disk + 64-entry RAM cache, `ETag`/`If-None-Match` `304` revalidation, SSRF & cross-origin redirect guards, 2 MiB streaming cap, binary detection, HTML-to-Markdown conversion, JSON schema distillation, and two-step `<5 ms` cached drill-down (`query`, `section`, `find`, `lines`).
  - `digest(text, opts?)` & `compact(text, opts?)`: structural distiller for JSON, HTML, Markdown, unified diffs, and noisy build/test logs (strips ANSI/OSC escapes and `\r` progress bars, collapses repetitive lines, preserves 100% of error diagnostics).
  - **Automatic smart overflow in `execute()` (`src/sandbox.mjs`)**: overflowing multi-line logs, JSON, HTML, Markdown, and diffs are structurally distilled inline while still saving the full raw output to `agy-codemode/out-*.txt`.
- Added Tests 15–17 in `test/verify.mjs` covering log compaction, JSON schema distillation, smart overflow error preservation, cached `fetchDigest` + `ETag 304`, SSRF/redirect/binary guards, and `search_tools` indexing (`17/17` tests pass).
- Refreshed real-world savings benchmarks (`README.md`, `README.en.md`, `assets/savings-dark.svg`, `assets/savings-light.svg`) across 74 Antigravity sessions over 15 days (`−31.2%` turns, `−19.6%` confirmed quota / `~$123.6`, plus `15.9×` spill & `10×–180×` web/API distillation benchmarks).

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
