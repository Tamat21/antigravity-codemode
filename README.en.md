[Русский](./README.md) | **English**

# antigravity-codemode

[![Google Antigravity](https://img.shields.io/badge/Google%20Antigravity-Skill%20%26%20Plugin-4285F4?style=flat-square)](https://github.com/Tamat21/antigravity-codemode)
[![License: MIT](https://img.shields.io/badge/License-MIT-green?style=flat-square)](./LICENSE)
[![CI](https://github.com/Tamat21/antigravity-codemode/actions/workflows/ci.yml/badge.svg)](https://github.com/Tamat21/antigravity-codemode/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Tamat21/antigravity-codemode?style=flat-square)](https://github.com/Tamat21/antigravity-codemode/releases/latest)
[![Node.js >= 22.19](https://img.shields.io/badge/Node.js-%3E%3D22.19.0-339933?style=flat-square)](./package.json)
[![Token Savings](https://img.shields.io/badge/Token%20Savings--27.3%25%20turns%20%7C%20282.5M%20cache-1A7F37?style=flat-square)](#real-world-token--time-savings)

**`antigravity-codemode` is a token-saving skill and plugin for Google Antigravity.** Instead of burning dozens of model turns and flooding the context window with raw tool output, the agent runs multi-step JavaScript pipelines inside an isolated QuickJS WASM sandbox (`@earendil-works/pi-codemode`) with Claude Code `$` shell ergonomics and a lazy MCP gateway (`@earendil-works/pi-mcp`).

## Real-World Token & Time Savings

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/savings-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/savings-light.svg">
  <img alt="antigravity-codemode real-world token and time savings chart for Google Antigravity" src="./assets/savings-dark.svg" width="100%">
</picture>

Measured across **86 production Antigravity sessions over 17 days** (`2026-11-22 — 2026-12-09`: `4,759` model turns, `1,710` `execute` calls — `1,216` successful JS + `347` direct `lang="python"`, and `31` `search_tools` calls). Includes verified multi-step runs (`>=2` inner ops) and live `v1.3+` `smart-distilled` compressions (Dec 7–9); API-equivalent cost uses tiered `<=200k` / `>200k` flagship Gemini Pro pricing.

| Metric | Confirmed Result (17 days, 86 sessions) |
| :--- | :--- |
| Inner tool/shell/FS/HTTP ops run inside `execute` | `3,073` (up to `84` in one turn, `1.9s` median script time) |
| Extra model turns eliminated | `1,783` (`−27.3%`, `4,759` instead of `6,542` turns) |
| Pure model wait time saved (`16.0s` med / `22.4s` avg per turn) | `~7.9–11.1 hours` (`475–667 min`) |
| `cache_read` tokens saved | `~282.5M` (`273.9M` turns + `8.6M` live `smart-distilled`) |
| Fresh `input` tokens saved | `~5.93M` (`5.52M` turns + `0.41M` direct `smart-distilled`) |
| `output` & reasoning tokens saved | `~1.83M` |
| Confirmed quota saved (API-equivalent) | **`−$137.1`** over 17 days (**`~$242/mo`** eq.; `−15.0%` across all sessions incl. heavy Roblox/Blender MCP, `−19.6%` on coding sessions) |

### Live Distiller Impact (`v1.3.0`) & `v1.4.0` Improvements

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/v14-patch-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/v14-patch-light.svg">
  <img alt="antigravity-codemode v1.4.0 vs v1.3.0 log and web distillation benchmark chart" src="./assets/v14-patch-dark.svg" width="100%">
</picture>

During the first **2.5 days of `v1.3.0`** (Dec 7–9, `10` coding sessions), automatic `smart-distilled` overflow compression fired **85 times** (plus `11` `fetchDigest` calls), keeping **1.62M chars (`~406K` direct tokens + `~8.6M` avoided downstream cache reads, `6.0×` median, up to `84.9×`, `~$3.4` in 2.5 days ≈ `~$41/mo`)** out of context.

**`v1.4.0`** ports 7 upgrades from [QwinkleTee/fastsh](https://github.com/QwinkleTee/fastsh) `v1.4` (MIT) — head-to-head vs `v1.3.0`:

| Benchmark (`v1.3.0 → v1.4.0`) | Raw Size | `v1.3.0` | **`v1.4.0`** | `v1.4.0` Gain |
| :--- | ---: | ---: | ---: | :--- |
| `pytest` + `cargo build` log (160 pass/compile + 1 fail) | `7,310 B` | `1,278 B` (`5.7×`) | **`465 B` (`15.7×`)** | **`−63.6%`** smaller, 100% failure & stack kept |
| Clean build log (`50 Compiling` + `0 errors, 0 failed`) | `1,244 B` | `1,244 B` (`1.0×`) | **`124 B` (`10.0×`)** | **`−90.0%`** smaller, zero false-positive errors |
| JS-rendered SPA page (`JSON-LD articleBody`) | `2,373 B` | `18 B` *(empty)* | **`2,104 B`** | Full article extracted without browser fallback |
| Live HTML docs (`doc.rust-lang.org` `struct.String`) | `667.4 KB` | `3.71 KB` (`179.9×`) | **`3.78 KB` (`176.3×`)** | Boilerplate demoted + `H1 > H2 > H3` breadcrumbs in `query`/`find` |
| Warning-heavy log (`120 warnings` + 1 buried `error[E0382]`) | `6,499 B` | unprioritized | **error + stack + context** | Hard errors always prioritized over warnings |

Combined, `antigravity-codemode v1.4.0` reduces quota spend by **`~20–30%` on coding & research workloads (`~$280–$350/mo` API-equivalent)** with **zero Turn-1 prompt overhead**.

Actual savings depend on task multi-step density, model latency, and active context size.

## Key Capabilities

- **QuickJS WASM sandbox**: isolates JavaScript execution (`process`, `require`, `fetch` disabled), enforces `256 MiB` memory limit and configurable execution timeouts.
- **Shell & Python ergonomics**: `$` and `$.pwsh` tagged templates with `.text()`, `.json()`, `.lines()`, `.cwd()`, `.timeout()`, `.env()`, `.nothrow()`, UTF-8 without BOM on Windows PowerShell, and direct UTF-8 `stdin` Python execution via `python(String.raw\`...\`)`.
- **Async FS & search helpers**: `read`, `readJson`, `write`, `edit`, `ls`, `glob`, `grep` (uses `rg` when installed with Node.js fallback), supporting both positional and object arguments.
- **Transactional state**: `store(key, val)` and `load(key)` persist across calls in a session only when scripts exit cleanly.
- **Smart web & log distiller (`v1.4.0`)**: `fetchDigest(url, opts?)` with 1-hour atomic disk/RAM cache + auto-GC, `ETag 304`, fail-closed DNS & IPv6 SSRF guards, HTML-to-Markdown + JSON-LD SPA fallback, boilerplate-filtered maps, JSON schema distillation, and `<5 ms` breadcrumb drill-down (`query`, `section`, `find`, `lines`); plus `digest()` / `compact()` with passing-test/build-chatter folding, zero-count error guards, and hard-error-over-warning priority (adapted from [QwinkleTee/fastsh](https://github.com/QwinkleTee/fastsh) `v1.4`, MIT).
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
| [antigravity-codemode](https://github.com/Tamat21/antigravity-codemode) | QuickJS WASM REPL, lazy MCP gateway & web/log distiller (`v1.4`) | `−27.3%` turns (`1,783`), `282.5M` cache (`~$137.1` / 17d), `~7.9–11.1h` |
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
