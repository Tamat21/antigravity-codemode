---
name: code-mode
description: Execute multi-step JavaScript pipelines in a Pi 1.0 QuickJS WASM sandbox with Claude Code $ shell/file helpers, persistent store/load state, and lazy MCP orchestration via codemode.
---

# Code Mode (`execute` & `search_tools`)

Combines **Claude Code Code Mode** ergonomics (`$`, `$.pwsh`, positional `edit`/`read`/`glob`/`grep`) with **Pi 1.0 Codemode** (`@earendil-works/pi-codemode` QuickJS WASM + `@earendil-works/pi-mcp` lazy MCP gateway).

## 1. Search -> Edit -> Verify in One Turn

```js
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
const files = await $`rg -l "function retryPolicy" src`.lines();
if (files.length === 0) return { edited: null };
const target = files[0];
await edit(target, "maxAttempts: 3", "maxAttempts: 5");
const testRun = await $`npm test -- retryPolicy`.nothrow();
return { edited: target, exitCode: testRun.exitCode, stdout: testRun.stdout.slice(-1500) };
```

## 2. Parallel Fan-Out & Local Aggregation

```js
const files = await glob("**/*.json", { limit: 100 });
const parsed = await Promise.allSettled(files.map((f) => readJson(f)));
return files
  .map((f, i) => ({ file: f, ok: parsed[i].status === "fulfilled", name: parsed[i].value?.name }))
  .filter((x) => !x.ok || x.name);
```

## 3. Stateful Pagination Across Calls (`store` / `load`)

`store()` writes persist in the session only when the script finishes without error:

```js
const cursor = (await load("scan_cursor")) ?? 0;
const all = await glob("src/**/*.ts");
const batch = all.slice(cursor, cursor + 20);
await store("scan_cursor", cursor + batch.length);
return { processed: batch.length, remaining: Math.max(0, all.length - cursor - batch.length) };
```

## 4. Lazy MCP Server Orchestration (Zero Schema Bloat)

1. Discover tool signatures with `mcp_codemode_repl_search_tools` (or `searchTools(...)` inside a script).
2. Invoke any server from `mcp_config.json` or `codemode-mcp.json` lazily via `mcp.call(server, tool, args)`:

```js
const servers = await mcp.listServers();
const sig = await describeTool("github.list_issues");
// Calls auto-connect lazily when needed:
// const issues = await mcp.call("github", "list_issues", { owner: "org", repo: "app" });
return { servers: servers.map((s) => `${s.name}(${s.cachedToolCount})`), sig: sig?.signature };
```

## 5. Direct & Embedded Python (No Shell or JS Escaping, UTF-8 Safe)

For standalone Python scripts (log parsing, JSON aggregation, analytics), pass `lang: "python"` directly to `execute` so backticks (`` ` ``) and `${...}` never hit QuickJS template syntax errors and raw stdout returns without JSON double-escaping:

```json
{
  "lang": "python",
  "code": "import sys; print(f'backtick=`ok` template=${{1}} arg={sys.argv[1]}')",
  "args": ["café—1"]
}
```

When combining Python with JS `mcp.call(...)` or `store`/`load`, use `await python(String.raw\`...\`, { args })` (all Code Mode globals are async — always `await` them):

```js
const res = await python(String.raw`
import json, re, sys
print(json.dumps({"arg": sys.argv[1], "ok": bool(re.search(r"[/\\]", "a\\b"))}, ensure_ascii=False))
`, { args: ["café—1"] });
return JSON.parse(res.stdout);
```

## 6. Smart Web & Log Distillation (`fetchDigest`, `digest`, `compact`)

Use `fetchDigest(url, opts?)` instead of raw `curl` / `urllib` when inspecting web docs, articles, or large JSON APIs (e.g., GitHub API): the first call returns a compact line-numbered structural map (`L1..LN`) and caches the page for 1 hour (`ETag 304`); follow-up calls drill down in `<5 ms` without re-downloading:

```js
// Step 1: fetch & build structural map (cached 1h, SSRF-guarded)
const map = await fetchDigest("https://doc.rust-lang.org/std/string/struct.String.html");
// Step 2: drill into exact section/query from cache (<5 ms)
const snippet = await fetchDigest("https://doc.rust-lang.org/std/string/struct.String.html", {
  query: "utf8 capacity reallocation",
  maxChars: 2000,
});
return { mapPreview: map.slice(0, 600), snippet };
```

Use `compact(logText)` or `digest(rawJsonOrHtml)` directly on large outputs (overflowing `execute` outputs also auto-distill while saving the full text to a temp file).

## 7. Adding Code-Mode-Only MCP Servers (0 Context Tokens)

Put servers you only want inside Code Mode into `~/.gemini/config/codemode-mcp.json` (on Windows: `%USERPROFILE%\.gemini\config\codemode-mcp.json`) or `plugins/codemode/codemode-mcp.json`:

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"]
    }
  }
}
```
