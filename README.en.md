[Русский](./README.md) | **English**

# antigravity-codemode

[![Google Antigravity](https://img.shields.io/badge/Google%20Antigravity-Skill%20%26%20Plugin-4285F4?style=flat-square)](https://github.com/Tamat21/antigravity-codemode)
[![License: MIT](https://img.shields.io/badge/License-MIT-green?style=flat-square)](./LICENSE)
[![CI](https://github.com/Tamat21/antigravity-codemode/actions/workflows/ci.yml/badge.svg)](https://github.com/Tamat21/antigravity-codemode/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Tamat21/antigravity-codemode?style=flat-square)](https://github.com/Tamat21/antigravity-codemode/releases/latest)
[![Node.js >= 22.19](https://img.shields.io/badge/Node.js-%3E%3D22.19.0-339933?style=flat-square)](./package.json)
[![Token Savings](https://img.shields.io/badge/Token%20Savings--31.2%25%20turns%20%7C%20--19.6%25%20quota-1A7F37?style=flat-square)](#real-world-token--time-savings)

**`antigravity-codemode` is a token-saving skill and plugin for Google Antigravity.** Instead of burning dozens of model turns and flooding the context window with raw tool output, the agent runs multi-step JavaScript pipelines inside an isolated QuickJS WASM sandbox (`@earendil-works/pi-codemode`) with Claude Code `$` shell ergonomics and a lazy MCP gateway (`@earendil-works/pi-mcp`).

## Real-World Token & Time Savings

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/savings-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/savings-light.svg">
  <img alt="antigravity-codemode real-world token and time savings chart for Google Antigravity" src="./assets/savings-dark.svg" width="100%">
</picture>

Measured across **74 production Antigravity sessions over 15 days** (`2026-11-22 — 2026-12-06`: `3,450` model turns, `1,467` `execute` calls — `1,185` successful JS + `155` direct `lang="python"`, and `26` `search_tools` calls). Base table counts only verified multi-step runs (`>=2` inner operations); API-equivalent cost uses tiered `<=200k` / `>200k` flagship Gemini Pro pricing.

| Metric | Confirmed Result (15 days) |
| :--- | :--- |
| Inner tool/shell/FS/HTTP ops run inside `execute` | `2,770` (up to `84` in one turn, `2.1s` median script time) |
| Extra model turns eliminated | `1,567` (`−31.2%`, `3,450` instead of `5,017` turns) |
| Pure model wait time saved (`15.0s` med / `22.1s` avg per turn) | `~6.5–9.6 hours` (`392–577 min`) |
| `cache_read` tokens saved | `~252.7M` |
| Fresh `input` tokens saved | `~4.85M` |
| `output` & reasoning tokens saved | `~1.61M` |
| Quota saved (API-equivalent, `v1.0–v1.2.1` base) | **`−19.6%`** (`~$123.6` saved over 15 days on `$507.4` spend, **`~$247/mo`** eq.) |

### Additional `v1.3.0` Impact (`fetchDigest` + `smartDigest`)

Across those same 74 sessions there were `199` overflow spills, `397` HTTP/web calls inside scripts, and `49` follow-up turns reading truncated overflow files (`~$3.6`, `~12–18 min`). Direct benchmarks of the new `v1.3.0` cross-platform Node.js distiller (adapted from [QwinkleTee/fastsh](https://github.com/QwinkleTee/fastsh), MIT):

| Benchmark (`v1.3.0`) | Raw Size | Distilled | Compression | Latency / Notes |
| :--- | ---: | ---: | ---: | :--- |
| Real `agy-codemode` spill files (`11` JSON/MD/diff/log files) | `282.4 KB` | **`17.8 KB`** | **`15.9×`** (`10.7×` med) | `100%` error lines preserved |
| Live HTML docs (`doc.rust-lang.org` `struct.String`) | `667.4 KB` | **`3.67 KB`** | **`179.9×`** | `420 ms` cold / **`5 ms`** cache hit |
| Live GitHub API JSON (`commits?per_page=20`) | `43.6 KB` | **`4.32 KB`** | **`10.1×`** | `557 ms` cold / **`2 ms`** cache hit |

Combining automatic overflow distillation with 1-hour cached `fetchDigest` adds an estimated **`−8–15%`** quota reduction on web/log-heavy workloads (slowing context growth toward `>200k` 2× pricing and `500k` compaction), lifting total `antigravity-codemode` savings to **`~25–30%` quota (`~$300–$380/mo` API-equivalent)** with **zero Turn-1 prompt overhead**.

Actual savings depend on task multi-step density, model latency, and active context size.

## Key Capabilities

- **QuickJS WASM sandbox**: isolates JavaScript execution (`process`, `require`, `fetch` disabled), enforces `256 MiB` memory limit and configurable execution timeouts.
- **Shell & Python ergonomics**: `$` and `$.pwsh` tagged templates with `.text()`, `.json()`, `.lines()`, `.cwd()`, `.timeout()`, `.env()`, `.nothrow()`, UTF-8 without BOM on Windows PowerShell, and direct UTF-8 `stdin` Python execution via `python(String.raw\`...\`)`.
- **Async FS & search helpers**: `read`, `readJson`, `write`, `edit`, `ls`, `glob`, `grep` (uses `rg` when installed with Node.js fallback), supporting both positional and object arguments.
- **Transactional state**: `store(key, val)` and `load(key)` persist across calls in a session only when scripts exit cleanly.
- **Smart web & log distiller (`v1.3.0`)**: `fetchDigest(url, opts?)` with 1-hour disk/RAM cache, `ETag 304`, SSRF & cross-origin redirect guards, HTML-to-Markdown structural maps, JSON schema distillation, and `<5 ms` drill-down (`query`, `section`, `find`, `lines`); plus `digest()` / `compact()` and automatic smart overflow distillation preserving 100% of error lines (adapted from [QwinkleTee/fastsh](https://github.com/QwinkleTee/fastsh), MIT).
- **Zero-bloat lazy MCP gateway**: indexes `mcp_config.json`, `codemode-mcp.json`, and cached schemas without spawning child processes until `mcp.connect()` or `mcp.call()`.

## Installation

**Requirements:** Google Antigravity, Node.js `>= 22.19.0`, and optionally `rg` (ripgrep), Git Bash (Windows), and Python 3.

Clone into a directory named `codemode` so it matches `"name": "codemode"` in `plugin.json` and exposes `mcp_codemode_repl_execute` / `mcp_codemode_repl_search_tools` as referenced in `rules/AGENTS.md`.

### Global Plugin (All Workspaces)

**Windows (PowerShell):**

```powershell
$pluginsDir = Join-Path $HOME ".gemini\config\plugins"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null
git clone https://github.com/Tamat21/antigravity-codemode.git (Join-Path $pluginsDir "codemode")
Set-Location (Join-Path $pluginsDir "codemode")
npm ci
npm test
```

**macOS / Linux:**

```bash
mkdir -p ~/.gemini/config/plugins
git clone https://github.com/Tamat21/antigravity-codemode.git ~/.gemini/config/plugins/codemode
cd ~/.gemini/config/plugins/codemode
npm ci
npm test
```

### Workspace Plugin (Per Project)

```bash
mkdir -p .agents/plugins
git clone https://github.com/Tamat21/antigravity-codemode.git .agents/plugins/codemode
cd .agents/plugins/codemode
npm ci
npm test
```

Start a new Antigravity session and verify `codemode` under **Customizations** and the `repl` MCP server under **Additional Options (...) -> MCP Servers**.

## Adding 0-Token Lazy MCP Servers

Add Code-Mode-only MCP servers to `~/.gemini/config/codemode-mcp.json` (or `codemode-mcp.json` inside the plugin directory; see [codemode-mcp.example.json](./codemode-mcp.example.json)). Their tool schemas stay out of the main system prompt and child processes launch only when `mcp.call()` runs.

## Google Antigravity Token-Saving Suite

| Repository | Focus | Verified Impact |
| :--- | :--- | :--- |
| [antigravity-codemode](https://github.com/Tamat21/antigravity-codemode) | QuickJS WASM REPL, lazy MCP gateway & web/log distiller (`v1.3`) | `−31.2%` turns, `−19.6%` quota (`~25–30%` w/ v1.3), `~6.5–9.6h` / 15 days |
| [antigravity-lean-coding](https://github.com/Tamat21/antigravity-lean-coding) | Minimal complete diffs + zero re-reads | `−18.6%` cost, `−20.5%` time, `−32.7%` code/test volume |
| [antigravity-read-guard-lite](https://github.com/Tamat21/antigravity-read-guard-lite) | Silent `PreToolUse` `read_file` cap + context rules | `−5–8%` quota & `~1–1.5h` auto (`−10–15%` with `/compact`) |
| [antigravity-ast-grep](https://github.com/Tamat21/antigravity-ast-grep) | Tree-sitter `outline`, AST search & batch codemods (no MCP) | `−35–60` turns, `~8–15M` cache & `~16–30m` / 7 days |
| [antigravity-lean-review](https://github.com/Tamat21/antigravity-lean-review) | On-demand diff review, repo audit (bugs outside diff) & `shortcut:` ledger | `100%` bugs outside diff (vs `78%`), `~5–15m/wk`, zero always-on rule cost |
| [antigravity-cache-shield](https://github.com/Tamat21/antigravity-cache-shield) | Prompt Cache shield (Plan Mode, images `>=150K`, TTL) | `−5.4–7.6%` quota auto (up to `−10.1%` w/ TTL notices) |
| [antigravity-token-audit](https://github.com/Tamat21/antigravity-token-audit) | On-demand session profiler, MCP diet & before/after CLI | Read-only 2s audit, `0` always-on rules, `0` hooks |

For the strongest combined savings, install the full suite: `antigravity-codemode` collapses multi-step loops, `antigravity-lean-coding` cuts redundant reads and rework, `antigravity-read-guard-lite` stops large files from bloating context, `antigravity-ast-grep` replaces full-directory reads and manual cross-file diffs with a local Tree-sitter CLI, and `antigravity-lean-review` runs on-demand quality reviews and repo audits.

## FAQ

**How does `antigravity-codemode` save tokens?**
Instead of streaming raw search results, full files, or multi-step test logs back into the LLM context on every tool call, scripts filter, edit, and aggregate locally and return only a compact JSON or text summary.

**Are MCP server schemas loaded into the system prompt?**
No. `search_tools` uses local BM25 indexing over config files and cached schemas without spawning MCP servers or injecting full JSON schemas into every turn.

**Is the sandbox completely isolated from the host?**
QuickJS isolates the JavaScript runtime (`process`, `require`, `fetch` unavailable, `256 MiB` RAM cap, timeout enforcement, and a guard blocking recursive deletion of drive roots/home directories). File and shell helpers run with your OS user permissions.

## License & Attribution

[MIT](./LICENSE). Smart web/log distillation heuristics (`src/digest.mjs`, `src/web.mjs`) are adapted for cross-platform Node.js from [QwinkleTee/fastsh](https://github.com/QwinkleTee/fastsh) (MIT).
