# Code Mode Routing & Quick Reference (`codemode` Plugin)

**Default for multi-step pipelines**: Use `mcp_codemode_repl_execute` (Pi 1.0 QuickJS WASM sandbox + Claude Code `$` REPL) and `mcp_codemode_repl_search_tools` proactively to collapse multi-turn shell, parsing, and MCP loops into **one turn** and keep raw output out of LLM context.

## Division of Labor (`codemode` + Built-in Tools)

| Task | Preferred Tool | Why |
| :--- | :--- | :--- |
| Single file read (<300 lines or known range) or single-block edit | Built-in `read_file` / `edit_file` | ~7ms local call, 0 MCP overhead |
| **>=2 dependent shell/file steps** (find -> parse -> filter -> update -> verify), **loops over files/items**, **parsing/filtering large stdout/logs/JSON (>2 KB)**, **persistent `store`/`load`**, or **>=3 chained/looped MCP calls** (e.g., GitHub, database, browser, or custom MCP servers) | **`mcp_codemode_repl_execute`** | Collapses 3-20 LLM turns into 1; raw data never bloats context |
| Discovering lazy MCP tool signatures before calling | **`mcp_codemode_repl_search_tools`** | Zero-spawn BM25 lookup; avoids reading schema `.json` files |
| Single lightweight shell command, interactive process, or >60s build/daemon | Built-in `run_command` | Direct execution without sandbox overhead |

## Hard Triggers (Do Not Fall Back to Serial `run_command` / `call_mcp_tool`)

- **No serial `run_command` chains**: Never spend `>=2` consecutive turns on `run_command` for CLI probes, fetches, inspection, or scripting — collapse `>=2` shell/file steps (including branching, parsing, or filtering `>2 KB` output) into one **`mcp_codemode_repl_execute`** call and `return` only the filtered summary. Keep `run_command` strictly for a single lightweight one-off command, `>60s` builds/downloads, `IsDaemon: true` servers/watchers, or interactive/streaming commands.
- **Python directly in `execute`**: Never run ad-hoc Python scripts through `run_command` — pass `lang: "python"` (and optional `args: [...]`) directly to **`execute`** (zero JS/shell escaping — safe for backticks and `${}`, raw UTF-8 stdout without JSON overhead); use JS + `await python(...)` only when mixing Python with `mcp.call(...)` or `store`/`load`.
- When calling a lazy MCP server >=3 times in a loop or filtering large MCP responses, orchestrate via `mcp.call(srv, tool, args)` inside **`execute`**.

## Sandbox Globals (`execute`)

- **Claude Code Shell**: `` await $`rg -l "foo" src`.text() ``, `.json()`, `.lines()`, `.nothrow()`, `.cwd(dir)`, `.timeout(ms)`, `.env(obj)`, `` $.pwsh`Get-Process` ``
- **Files & Search** (async — always `await`): `read(path, opts?)`, `readJson(path)`, `write(path, content, opts?)`, `edit(path, oldText, newText, opts?)`, `ls(dir?)`, `glob(pattern, opts?)`, `grep(pattern, opts?)`, `bash(cmd, opts?)`, `pwsh(cmd, opts?)`, `python(code, opts?)` / `py(...)`
- **Web & Log Distillation** (async — always `await`): `fetchDigest(url, opts?)` (1h cache + ETag `304` + SSRF guard; two-step drill-down via `{ query, section, find, lines, fresh }`), `digest(text, opts?)`, `compact(text, opts?)` (also runs automatically when `execute` output overflows)
- **Pi 1.0 Output & State**: `text(val)`, `image(val)`, `console.log(...)`, `return val`, `exit()`, `store(key, val)` / `load(key)` (committed only on success), `// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}` on line 1
- **Discovery & MCP Gateway**: `ALL_TOOLS`, `searchTools(q, opts?)`, `describeTool(name)`, `describeNamespace(ns)`, `mcp.listServers()`, `mcp.connect(srv)`, `mcp.call(srv, tool, args)`, `mcp.disconnect(srv)`, `mcp.listResources(srv)`, `mcp.readResource(srv, uri)`

## Hygiene

1. Write raw JS for `code` (no markdown fences); `// @options: {...}` on line 1 only; **`await` every file/shell/mcp global**.
2. For pure Python tasks, pass `lang: "python"` (and optional `args: [...]`) directly to `execute` so backticks and `${...}` never break JS template parsing; when embedding Python inside JS, wrap it in `String.raw\`...\`` with `await python(...)`.
3. Filter/aggregate large outputs inside JS/Python and `return` only the compact answer.
4. Put 0-token lazy MCP servers into `~/.gemini/config/codemode-mcp.json` or `plugins/codemode/codemode-mcp.json`.
