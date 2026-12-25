import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";
import { classifyLogLine, compactLog, containsKeywordOutsideZeroCount, digestDocument, htmlToMarkdown } from "../src/digest.mjs";
import { McpBridge } from "../src/mcp-bridge.mjs";
import { CodeModeRunner } from "../src/sandbox.mjs";
import { ToolSearchEngine } from "../src/search.mjs";
import { buildLocalTools, resolveSafeFallbackCwd } from "../src/tools-local.mjs";
import { clearWebCacheForTest, gcDirectoryFiles, isPrivateOrReservedIp } from "../src/web.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "antigravity-codemode-test-"));
const workDir = path.join(tmpRoot, "workspace");
await fsp.mkdir(path.join(workDir, "src"), { recursive: true });

const mockCacheRoot = path.join(tmpRoot, "mcp-cache");
const demoCacheDir = path.join(mockCacheRoot, "demo");
await fsp.mkdir(demoCacheDir, { recursive: true });

await fsp.writeFile(
	path.join(demoCacheDir, "inspect_item.json"),
	JSON.stringify({
		name: "inspect_item",
		description: "Inspect a demo item by ID.",
		inputSchema: {
			type: "object",
			properties: { itemId: { type: "string", description: "Target item ID" } },
			required: ["itemId"],
		},
	}),
	"utf8",
);
await fsp.writeFile(
	path.join(demoCacheDir, "list_items.json"),
	JSON.stringify({
		name: "list_items",
		description: "List available demo items.",
		inputSchema: {
			type: "object",
			properties: { limit: { type: "integer" } },
		},
	}),
	"utf8",
);

const mockConfigPath = path.join(tmpRoot, "codemode-mcp.json");
await fsp.writeFile(
	mockConfigPath,
	JSON.stringify({
		mcpServers: {
			mock: {
				command: process.execPath,
				args: [path.join(pluginRoot, "test", "mock-mcp.mjs")],
			},
		},
	}),
	"utf8",
);

const results = [];
async function test(name, fn) {
	const t0 = Date.now();
	try {
		await fn();
		results.push({ name, ok: true, ms: Date.now() - t0 });
		console.log(`PASS ${name} (${Date.now() - t0}ms)`);
	} catch (error) {
		results.push({ name, ok: false, ms: Date.now() - t0, error });
		console.error(`FAIL ${name}: ${error.stack || error.message}`);
	}
}

const bridge = new McpBridge({
	configSources: [{ path: mockConfigPath, source: "test-codemode" }],
	cacheDir: mockCacheRoot,
});
const { specs: localSpecs } = buildLocalTools(() => workDir);
const searchEngine = new ToolSearchEngine({ localSpecs, mcpBridge: bridge });
const runner = new CodeModeRunner({
	mcpBridge: bridge,
	searchEngine,
	getDefaultCwd: () => workDir,
});

try {
	await test("1. Positional & object file helpers (write, read, readJson, edit, ls, glob, grep)", async () => {
		const res = await runner.execute({
			code: `
				await write("src/config.ts", "export const retryPolicy = {\\n  maxAttempts: 3,\\n};\\n");
				await write({ path: "src/meta.json", content: JSON.stringify({ name: "demo", ver: 1 }) });
				const raw = await read("src/config.ts");
				const line2 = await read("src/config.ts", { startLine: 2, endLine: 2 });
				const meta = await readJson("src/meta.json");
				const e1 = await edit("src/config.ts", "maxAttempts: 3", "maxAttempts: 5");
				const e2 = await tools.edit({ path: "src/config.ts", oldText: "maxAttempts: 5", newText: "maxAttempts: 7" });
				const entries = await ls("src");
				const globbed = await glob("**/*.ts");
				const grepped = await grep("maxAttempts", { path: "src" });
				const filesOnly = await grep("maxAttempts", { path: "src", filesOnly: true });
				return { rawHas3: raw.includes("3"), line2: line2.trim(), meta, e1: e1.replacements, e2: e2.replacements, entries: entries.map(x => x.name), globbed, totalMatches: grepped.totalMatches, filesOnly };
			`,
		});
		assert.equal(res.isError, false, res.text);
		const jsonPart = res.text.slice(res.text.indexOf("{"));
		const data = JSON.parse(jsonPart);
		assert.equal(data.rawHas3, true);
		assert.equal(data.line2, "maxAttempts: 3,");
		assert.deepEqual(data.meta, { name: "demo", ver: 1 });
		assert.equal(data.e1, 1);
		assert.equal(data.e2, 1);
		assert.deepEqual(data.entries, ["config.ts", "meta.json"]);
		assert.deepEqual(data.globbed, ["src/config.ts"]);
		assert.equal(data.totalMatches, 1);
		assert.deepEqual(data.filesOnly, ["src/config.ts"]);
	});

	await test("2. Claude Code $ and $.pwsh shell template helpers + chaining + Promise.all", async () => {
		const isWin = process.platform === "win32";
		const res = await runner.execute({
			code: `
				const arg = "hello 'world'";
				const out = await $\`printf '%s' \${arg}\`.text();
				const jsonOut = await $\`printf '{"ok":true,"n":42}'\`.json();
				const lines = await $\`printf 'a\\nb\\nc\\n'\`.lines();
				const fail = await $\`exit 7\`.nothrow();
				const pw = ${isWin ? `await $.pwsh\`Write-Output ('pw:' + 123)\`.text()` : `"pw:123"`};
				const sub = await $\`pwd\`.cwd("src").text();
				const [p1, p2] = await Promise.all([$\`echo one\`.text(), $\`echo two\`.text()]);
				return { out, jsonOut, lines, exitCode: fail.exitCode, pw: pw.trim(), sub: sub.trim(), p1: p1.trim(), p2: p2.trim() };
			`,
		});
		assert.equal(res.isError, false, res.text);
		const data = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(data.out, "hello 'world'");
		assert.deepEqual(data.jsonOut, { ok: true, n: 42 });
		assert.deepEqual(data.lines, ["a", "b", "c"]);
		assert.equal(data.exitCode, 7);
		assert.equal(data.pw, "pw:123");
		assert.match(data.sub, /src$/i);
		assert.equal(data.p1, "one");
		assert.equal(data.p2, "two");
	});

	await test("3. Pi 1.0 @options truncation + overflow temp file + text/console/exit", async () => {
		const res = await runner.execute({
			code: `// @options: {"max_output_tokens": 60, "timeout_ms": 15000}
				text("START-" + "X".repeat(800) + "-END");
				console.log("dbg-line");
				exit();
				text("unreachable");
			`,
		});
		assert.equal(res.isError, false, res.text);
		assert.match(res.text, /truncated \d+ chars; full output saved to /);
		const m = res.text.match(/saved to ([^\]]+)\] /);
		assert.ok(m, "expected overflow file path");
		const saved = await fsp.readFile(m[1], "utf8");
		assert.ok(saved.includes("START-"));
		assert.ok(saved.includes("dbg-line"));
		assert.ok(!saved.includes("unreachable"));
	});

	await test("4. Stateful store()/load() commits on success and rolls back on failure", async () => {
		const r1 = await runner.execute({
			code: `store("cursor", { page: 2 }); return load("cursor");`,
		});
		assert.equal(r1.isError, false);
		assert.match(r1.text, /"page": 2/);

		const rFail = await runner.execute({
			code: `store("cursor", { page: 999 }); throw new Error("boom");`,
		});
		assert.equal(rFail.isError, true);

		const r2 = await runner.execute({
			code: `return load("cursor");`,
		});
		assert.equal(r2.isError, false);
		assert.match(r2.text, /"page": 2/);
		assert.doesNotMatch(r2.text, /999/);
	});

	await test("5. QuickJS sandbox isolation & timeout termination", async () => {
		const iso = await runner.execute({
			code: `return { hasProcess: typeof process, hasRequire: typeof require, hasFetch: typeof fetch };`,
		});
		assert.equal(iso.isError, false);
		assert.deepEqual(JSON.parse(iso.text.slice(iso.text.indexOf("{"))), {
			hasProcess: "undefined",
			hasRequire: "undefined",
			hasFetch: "undefined",
		});

		const to = await runner.execute({
			code: `while (true) {}`,
			timeoutMs: 300,
		});
		assert.equal(to.isError, true);
		assert.match(to.text, /timed out|timeout/i);
	});

	await test("6. Zero-spawn search_tools indexes cached MCP schemas", async () => {
		const cachedCount = bridge.getAllIndexedTools().length;
		assert.equal(cachedCount, 2, `Expected 2 cached fixture tools, got ${cachedCount}`);
		const matches = searchEngine.searchTools("inspect_item", { namespace: "demo", limit: 5 });
		assert.ok(matches.length > 0, "Expected demo.inspect_item in cached index");
		const sig = searchEngine.describeTool("demo.inspect_item");
		assert.ok(sig?.signature.includes("mcp__demo__inspect_item"), `Unexpected sig: ${sig?.signature}`);
	});

	await test("7. Lazy MCP Gateway connect + call + tools.mcp__* + resources + disconnect", async () => {
		const r1 = await runner.execute({
			code: `
				const before = (await mcp.listServers()).find(s => s.name === "mock");
				const echoed = await mcp.call("mock", "echo", { message: "hi-lazy" });
				const resList = await mcp.listResources("mock");
				const resBody = await mcp.readResource("mock", "mock://info");
				return { beforeConnected: before.connected, echoed, resUri: resList[0]?.uri, resText: resBody.contents[0]?.text };
			`,
		});
		assert.equal(r1.isError, false, r1.text);
		const d1 = JSON.parse(r1.text.slice(r1.text.indexOf("{")));
		assert.equal(d1.beforeConnected, false);
		assert.equal(d1.echoed, "echo:hi-lazy");
		assert.equal(d1.resUri, "mock://info");
		assert.equal(d1.resText, "hello-from-mock-resource");

		const r2 = await runner.execute({
			code: `
				const added = await tools.mcp__mock__add({ a: 19, b: 23 });
				const disc = await mcp.disconnect("mock");
				return { added, disc };
			`,
		});
		assert.equal(r2.isError, false, r2.text);
		const d2 = JSON.parse(r2.text.slice(r2.text.indexOf("{")));
		assert.deepEqual(d2.added, { sum: 42 });
		assert.equal(d2.disc.disconnected, true);
	});

	await test("8. Full E2E MCP Stdio Server (src/server.mjs) handshake + listTools + callTool", async () => {
		const client = new McpClient({
			name: "verify-harness",
			version: "1.0.0",
			roots: [{ uri: new URL(`file:///${workDir.replace(/\\/g, "/")}`).href, name: "workspace" }],
		});
		const transport = new StdioTransport({
			command: process.execPath,
			args: [path.join(pluginRoot, "src", "server.mjs")],
			cwd: pluginRoot,
			stderr: "pipe",
		});
		try {
			await client.connect(transport);
			const tools = await client.listTools();
			const names = tools.map((t) => t.name).sort();
			assert.deepEqual(names, ["execute", "search_tools"]);

			const searchRes = await client.callTool("search_tools", {
				query: "readJson",
				namespace: "fs",
				limit: 3,
			});
			assert.equal(searchRes.isError, undefined);
			assert.match(searchRes.content[0].text, /readJson/);

			const execRes = await client.callTool("execute", {
				cwd: workDir,
				code: `
					const files = await grep("retryPolicy", { path: "src", filesOnly: true });
					await edit(files[0], "maxAttempts: 7", "maxAttempts: 9");
					const updated = await read(files[0]);
					return { file: files[0], has9: updated.includes("maxAttempts: 9") };
				`,
			});
			assert.equal(execRes.isError, undefined, execRes.content[0].text);
			assert.match(execRes.content[0].text, /"has9": true/);
		} finally {
			await client.close();
		}
	});

	await test("9. PowerShell UTF-8 without BOM + PYTHONUTF8=1 when piping to python", async () => {
		if (process.platform !== "win32") {
			console.log("  (non-Windows platform: skipping PowerShell pipe check)");
			return;
		}
		const res = await runner.execute({
			code: `
				const out = await $.pwsh\`
@'
import json
print(json.dumps({"txt": "Привет — тест − 5²"}, ensure_ascii=False))
'@ | python -
\`.text();
				return JSON.parse(out.trim());
			`,
		});
		assert.equal(res.isError, false, res.text);
		assert.doesNotMatch(res.text, /U\+FEFF|cp1251/i);
		const parsed = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(parsed.txt, "Привет — тест − 5²");
	});

	await test("10. Native python()/py()/tools.python() direct UTF-8 stdin without shell quoting", async () => {
		const res = await runner.execute({
			code: `
				const pyRes = await python(String.raw\`
import json, re, sys
pat = r"[/\\\\]"
print(json.dumps({
  "arg": sys.argv[1],
  "matched": bool(re.search(pat, "dir\\\\file")),
  "quote_test": "it's \\"ok\\" — №1 − 2²"
}, ensure_ascii=False))
\`, { args: ["аргумент-1"] });
				const pyAlias = await py("print('alias-ok')");
				const pyTool = await tools.python({ code: "print('tool-ok')" });
				return {
					exitCode: pyRes.exitCode,
					parsed: JSON.parse(pyRes.stdout),
					aliasOut: pyAlias.stdout.trim(),
					toolOut: pyTool.stdout.trim(),
				};
			`,
		});
		assert.equal(res.isError, false, res.text);
		const data = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(data.exitCode, 0);
		assert.equal(data.parsed.arg, "аргумент-1");
		assert.equal(data.parsed.matched, true);
		assert.equal(data.parsed.quote_test, 'it\'s "ok" — №1 − 2²');
		assert.equal(data.aliasOut, "alias-ok");
		assert.equal(data.toolOut, "tool-ok");
	});

	await test("11. Call counter counts globals + missing-await hint on TypeError", async () => {
		const okRes = await runner.execute({
			code: `
				const entries = await ls(".");
				const cfg = await read("src/config.ts");
				const p = await python("print(1)");
				return { count: entries.length, hasCfg: cfg.length > 0, py: p.stdout.trim() };
			`,
		});
		assert.equal(okRes.isError, false, okRes.text);
		assert.match(okRes.text, /Script completed \(\d+ms, 3 calls\)/);

		const errRes = await runner.execute({
			code: `
				const e = ls(".");
				return e.filter(Boolean);
			`,
		});
		assert.equal(errRes.isError, true);
		assert.match(errRes.text, /did you forget 'await'\?/i);
	});

	await test("12. Catastrophic deletion guard blocks root/Users while allowing local subdirs", async () => {
		const safeSub = path.join(workDir, "disposable-sub");
		await fsp.mkdir(safeSub, { recursive: true });
		await fsp.writeFile(path.join(safeSub, "note.txt"), "ok", "utf8");

		const res = await runner.execute({
			code: `
				let blockedRoot = false;
				let blockedWinUsers = false;
				try {
					await bash("rm -rf /");
				} catch (e) {
					blockedRoot = /Blocked catastrophic/i.test(String(e));
				}
				try {
					await pwsh("Remove-Item -Recurse C:\\\\Users\\\\someone");
				} catch (e) {
					blockedWinUsers = /Blocked catastrophic/i.test(String(e));
				}
				await bash("rm -rf ./disposable-sub");
				const remaining = (await ls(".")).map(x => x.name);
				return { blockedRoot, blockedWinUsers, remaining };
			`,
		});
		assert.equal(res.isError, false, res.text);
		const data = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(data.blockedRoot, true);
		assert.equal(data.blockedWinUsers, true);
		assert.ok(!data.remaining.includes("disposable-sub"));
	});

	await test("13. Direct lang='python' runs raw Python without JS backtick or template escaping", async () => {
		const pyCode = [
			"import json, sys",
			's = "backtick=`ok` template=${val} win=C:\\\\Users\\\\test"',
			'print(json.dumps({"s": s, "arg": sys.argv[1]}, ensure_ascii=False))',
		].join("\n");
		const res = await runner.execute({
			lang: "python",
			code: pyCode,
			args: ["привет-1"],
		});
		assert.equal(res.isError, false, res.text);
		assert.match(res.text, /^Python completed \(\d+ms, exit 0\)/);
		const payload = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(payload.s, "backtick=`ok` template=${val} win=C:\\Users\\test");
		assert.equal(payload.arg, "привет-1");

		const errRes = await runner.execute({
			lang: "python",
			code: 'import sys; sys.stderr.write("boom\\n"); sys.exit(2)',
		});
		assert.equal(errRes.isError, true);
		assert.match(errRes.text, /Python failed \(\d+ms, exit 2\)/);
		assert.match(errRes.text, /boom/);
	});

	await test("14. Compact JSON (>250 chars) and search_tools maxChars budget folding", async () => {
		const bigRes = await runner.execute({
			code: "return Array.from({ length: 12 }, (_, i) => ({ index: i, label: 'item-' + i, nested: { ok: true, score: i * 10 } }));",
		});
		assert.equal(bigRes.isError, false, bigRes.text);
		const jsonLine = bigRes.text.split("\n")[1];
		assert.ok(jsonLine.startsWith("[{\"index\":0"), "Expected compact single-line JSON for >250-char payload");
		assert.equal(JSON.parse(jsonLine).length, 12);

		const report = searchEngine.formatSearchReport({ query: "", limit: 15, detail: "signatures", maxChars: 900 });
		assert.match(report, /folded to summary under 900-char budget/i);
		assert.ok(report.length < 3200, `Expected compact folded search report, got ${report.length} chars`);
	});

	await test("15. Smart log compaction, JSON schema digest, and smart overflow in execute()", async () => {
		const res = await runner.execute({
			code: `
				const noisy = [
					"2026-12-07T01:00:01Z INFO fetching item 1001 (12ms)",
					...Array.from({ length: 80 }, (_, i) => "\\x1b[32m2026-12-07T01:00:02Z INFO fetching item " + (1002 + i) + " (" + (10 + i) + "ms)\\x1b[0m"),
					"Downloading 10%\\rDownloading 50%\\rDownloading 100%",
					"ERROR: ECONNREFUSED on upstream db-primary:5432",
					"    at connectPool (src/db.ts:88:12)",
					...Array.from({ length: 40 }, () => "2026-12-07T01:00:09Z INFO heartbeat ok"),
					"Summary: 120 processed, 1 failed",
				].join("\\n");
				const compacted = await compact(noisy, { maxChars: 1500 });

				const bigJson = JSON.stringify(
					Array.from({ length: 60 }, (_, i) => ({
						id: i + 1,
						name: "repo-" + i,
						full_name: "org/repo-" + i,
						description: "Long description text ".repeat(10),
						stars: i * 17,
					}))
				);
				const jsonDig = await digest(bigJson, { maxChars: 1200, meta: true });

				return { compacted, jsonRatio: jsonDig.ratio, jsonText: jsonDig.text, hasFetch: typeof fetch };
			`,
		});
		assert.equal(res.isError, false, res.text);
		const data = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(data.hasFetch, "undefined");
		assert.ok(!data.compacted.includes("\x1b["), "ANSI escapes must be stripped");
		assert.ok(data.compacted.includes("Downloading 100%") && !data.compacted.includes("Downloading 10%"));
		assert.ok(data.compacted.includes("ECONNREFUSED on upstream db-primary:5432"), "Error line must be preserved");
		assert.ok(data.compacted.includes("similar lines omitted") || data.compacted.includes("×40"));
		assert.ok(data.jsonRatio >= 5, `Expected >=5x JSON compression, got ${data.jsonRatio}x`);
		assert.match(data.jsonText, /JSON Array: 60 items/);

		// Verify automatic smart-overflow distillation on huge multi-line output keeps middle errors + spill contract
		const overflowRes = await runner.execute({
			maxOutputChars: 900,
			code: `
				const lines = [
					...Array.from({ length: 120 }, (_, i) => "2026-12-07T01:00:00Z INFO tick " + i),
					"FATAL: buried middle error token=ERR_MID_99",
					...Array.from({ length: 120 }, (_, i) => "2026-12-07T01:01:00Z INFO tock " + i),
					"DONE exit=1",
				];
				text(lines.join("\\n"));
			`,
		});
		assert.equal(overflowRes.isError, false, overflowRes.text);
		assert.match(overflowRes.text, /smart-distilled \(log/);
		assert.match(overflowRes.text, /truncated \d+ chars; full output saved to /);
		assert.ok(overflowRes.text.includes("ERR_MID_99"), "Middle error must survive smart overflow");
	});

	await test("16. fetchDigest() HTML->MD map, 1h cache + ETag 304, drill-down, JSON & SSRF guards", async () => {
		clearWebCacheForTest();
		let htmlHits = 0;
		const longSections = Array.from(
			{ length: 20 },
			(_, i) =>
				`<h2>Section ${i + 1}</h2><p>${`Detailed documentation body paragraph for section ${i + 1}. `.repeat(12)}</p>`,
		).join("\n");
		const htmlPage = `<!doctype html><html><head><title>Retry Docs</title><style>.x{color:red}</style></head><body><nav>Home | Pricing | Login</nav><main><h1>Retry Policy Guide</h1><p>Intro text for testing.</p>${longSections}<h2>Backoff Formula</h2><p>Use exponential jitter with SECRET_BACKOFF_FACT=42ms base delay.</p><pre><code class="language-js">const delay = base * 2 ** attempt;</code></pre></main><footer>Copyright 2026</footer><script>alert('noise')</script></body></html>`;
		const apiJson = JSON.stringify(
			Array.from({ length: 40 }, (_, i) => ({
				id: 1000 + i,
				tag_name: `v1.${i}.0`,
				name: `Release ${i}`,
				body: "Changelog details ".repeat(25),
			})),
		);

		const srv = http.createServer((req, res) => {
			if (req.url === "/docs") {
				htmlHits++;
				if (req.headers["if-none-match"] === '"etag-docs-1"') {
					res.writeHead(304, { etag: '"etag-docs-1"' });
					res.end();
					return;
				}
				res.writeHead(200, { "content-type": "text/html; charset=utf-8", etag: '"etag-docs-1"' });
				res.end(htmlPage);
				return;
			}
			if (req.url === "/api/releases") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(apiJson);
				return;
			}
			if (req.url === "/bin") {
				res.writeHead(200, { "content-type": "application/pdf" });
				res.end(Buffer.from("%PDF-1.4\0\0binary"));
				return;
			}
			if (req.url === "/redir-ssrf") {
				res.writeHead(302, { location: `http://localhost:${srv.address().port}/docs` });
				res.end();
				return;
			}
			res.writeHead(404);
			res.end("not found");
		});

		await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
		const port = srv.address().port;
		const base = `http://127.0.0.1:${port}`;
		try {
			const r1 = await runner.execute({
				code: `
					const map = await fetchDigest("${base}/docs", { maxChars: 2200, meta: true });
					const sec = await fetchDigest("${base}/docs", { section: "Backoff Formula", maxChars: 1500, meta: true });
					const qry = await fetchDigest("${base}/docs", { query: "exponential jitter SECRET_BACKOFF_FACT", maxChars: 1500, meta: true });
					const reval = await fetchDigest("${base}/docs", { ttlMs: 0, maxChars: 1500, meta: true });
					const api = await fetchDigest("${base}/api/releases", { maxChars: 1500, meta: true });

					let blockedMeta = false;
					try { await fetchDigest("http://169.254.169.254/latest/meta-data/"); } catch (e) { blockedMeta = /metadata/i.test(String(e)); }
					let blockedPriv = false;
					try { await fetchDigest("${base}/docs", { blockPrivate: true, fresh: true }); } catch (e) { blockedPriv = /private|loopback/i.test(String(e)); }
					let blockedRedir = false;
					try { await fetchDigest("${base}/redir-ssrf", { fresh: true }); } catch (e) { blockedRedir = /private|internal|loopback/i.test(String(e)); }
					let blockedBin = false;
					try { await fetchDigest("${base}/bin", { fresh: true }); } catch (e) { blockedBin = /Binary/i.test(String(e)); }

					return {
						mapState: map.cacheState,
						mapRatio: map.ratio,
						mapText: map.text,
						secState: sec.cacheState,
						secText: sec.text,
						qryText: qry.text,
						revalState: reval.cacheState,
						apiRatio: api.ratio,
						apiText: api.text,
						blockedMeta,
						blockedPriv,
						blockedRedir,
						blockedBin,
					};
				`,
			});
			assert.equal(r1.isError, false, r1.text);
			const d = JSON.parse(r1.text.slice(r1.text.indexOf("{")));
			assert.equal(d.mapState, "miss");
			assert.ok(d.mapRatio >= 3, `Expected >=3x HTML compression, got ${d.mapRatio}x`);
			assert.ok(!d.mapText.includes("alert('noise')"), "Script tags must be stripped");
			assert.ok(!d.mapText.includes("Pricing | Login"), "Nav tags must be stripped");
			assert.ok(d.mapText.includes("Backoff Formula"), "Structural map should list headings");
			assert.equal(d.secState, "hit", "Second fetchDigest should hit 1h cache");
			assert.ok(d.secText.includes("SECRET_BACKOFF_FACT=42ms"));
			assert.ok(d.qryText.includes("SECRET_BACKOFF_FACT=42ms"));
			assert.equal(d.revalState, "304", "Expired cache with ETag should revalidate with 304");
			assert.equal(htmlHits, 2, "Expected exactly 2 HTTP requests (initial + 304 revalidation)");
			assert.ok(d.apiRatio >= 8, `Expected >=8x JSON API compression, got ${d.apiRatio}x`);
			assert.match(d.apiText, /JSON Array: 40 items/);
			assert.equal(d.blockedMeta, true);
			assert.equal(d.blockedPriv, true);
			assert.equal(d.blockedRedir, true);
			assert.equal(d.blockedBin, true);
		} finally {
			await new Promise((resolve) => srv.close(resolve));
		}
	});

	await test("17. search_tools indexes fetchDigest (web) and digest/compact (text)", async () => {
		const webMatches = searchEngine.searchTools("fetchDigest html cache", { namespace: "web", limit: 3 });
		assert.ok(webMatches.some((m) => m.name === "fetchDigest"), "Expected fetchDigest in web namespace");
		const txtMatches = searchEngine.searchTools("compact log error", { namespace: "text", limit: 3 });
		assert.ok(txtMatches.some((m) => m.name === "compact"), "Expected compact in text namespace");
	});

	await test("18. v1.4 zero-count guard, passing-test/build-chatter folding, and error-over-warning priority", async () => {
		assert.equal(containsKeywordOutsideZeroCount("Build succeeded: 0 errors, 0 failed", "error", true), false);
		assert.equal(containsKeywordOutsideZeroCount("Build succeeded: 0 errors, 0 failed", "failed", false), false);
		assert.equal(containsKeywordOutsideZeroCount("Errors: 0 | failed=0", "error", true), false);
		assert.equal(containsKeywordOutsideZeroCount("10 failed, 2 errors", "failed", false), true);
		assert.equal(classifyLogLine("Summary: 0 errors, 0 warnings, 0 failed").level, "none");
		assert.equal(classifyLogLine("tests/test_api.py::test_auth PASSED [ 50%]").isChatterOrPass, true);
		assert.equal(classifyLogLine("Compiling serde v1.0.210").isChatterOrPass, true);
		assert.equal(classifyLogLine("--- PASS: TestRouter (0.01s)").isChatterOrPass, true);

		const suiteLog = [
			...Array.from({ length: 20 }, (_, i) => `Compiling crate_${i} v0.1.0`),
			...Array.from({ length: 25 }, (_, i) => `tests/test_mod.py::test_case_${i} PASSED [ ${Math.min(99, i * 4)}%]`),
			"FAILED tests/test_mod.py::test_payment - AssertionError: expected 200 got 500",
			"    at verifyPayment (src/pay.py:42)",
			"Summary: 25 passed, 1 failed, 0 errors",
		].join("\n");
		const folded = compactLog(suiteLog, { maxChars: 1200 });
		assert.match(folded, /passing test \/ build lines folded/);
		assert.ok(folded.includes("test_payment"), "Failing test must survive folding");
		assert.ok(folded.includes("src/pay.py:42"), "Stack context must survive folding");

		// 60 noisy warnings must never crowd out 1 buried hard error block under a tight budget
		const warnHeavyLog = [
			"Start build",
			...Array.from({ length: 60 }, (_, i) => `warning: unused variable x_${i} in src/mod_${i}.rs:${i + 10}`),
			"Checking target src/core.rs",
			"error[E0382]: borrow of moved value: `payload`",
			"    --> src/core.rs:144:18",
			...Array.from({ length: 40 }, (_, i) => `warning: dead_code helper_${i} in src/util_${i}.rs:${i + 5}`),
			"Build exited with status 1",
		].join("\n");
		const prioritized = compactLog(warnHeavyLog, { maxChars: 900 });
		assert.ok(prioritized.includes("error[E0382]"), "Hard error must win priority over 100 warnings");
		assert.ok(prioritized.includes("src/core.rs:144:18"), "Error stack continuation must survive");
		assert.ok(prioritized.includes("Checking target src/core.rs"), "1-line pre-context must survive");
	});

	await test("19. v1.4 Markdown breadcrumbs, boilerplate demotion, camelCase query, and JSON-LD HTML fallback", async () => {
		const doc = [
			"# Service Guide",
			"Intro paragraph.",
			"## Retry Policy",
			"Overview of retries.",
			"### Backoff Formula",
			"Configure backoff_delay with jitter to avoid thundering herds.",
			"### Connection Pool",
			...Array.from({ length: 20 }, (_, i) => `Pool detail line ${i + 1} with extra sizing guidance for production.`),
			"## Trait Implementations",
			"impl Clone for Retry {}",
			"## Blanket Implementations",
			"impl<T> Any for T {}",
			"## References",
			"RFC 9110.",
		].join("\n");

		const map = digestDocument(doc, { maxChars: 950 });
		assert.ok(map.includes("Backoff Formula"), "Content heading must appear in map");
		assert.ok(map.includes("boilerplate section(s) omitted"), "Boilerplate headings should be demoted from map");
		assert.ok(!map.includes("L1: ## Blanket Implementations"));

		const found = digestDocument(doc, { find: "thundering herds", maxChars: 900 });
		assert.ok(found.includes("Service Guide > Retry Policy > Backoff Formula"), `Expected breadcrumb in find: ${found}`);

		const queried = digestDocument(doc, { query: "backoffDelay thundering", maxChars: 900 });
		assert.ok(queried.includes("Service Guide > Retry Policy > Backoff Formula"), `Expected breadcrumb in query: ${queried}`);
		assert.ok(queried.includes("backoff_delay"), "camelCase query should match snake_case identifier");

		const jsRenderedHtml = `<!doctype html><html><head><title>App</title><script type="application/ld+json">${JSON.stringify({
			"@context": "https://schema.org",
			"@type": "TechArticle",
			headline: "Zero-Allocation Parsers in Rust",
			description: "How to parse logs without heap churn.",
			articleBody: "Using byte slices and reusable buffers cuts parser allocations by 90% in hot loops. ".repeat(5),
		})}</script></head><body><div id="root"></div><script>window.__BOOT__=1;</script></body></html>`;
		const conv = htmlToMarkdown(jsRenderedHtml);
		assert.ok(conv.markdown.includes("Zero-Allocation Parsers in Rust"), "JSON-LD headline must populate thin SPA HTML");
		assert.ok(conv.markdown.includes("cuts parser allocations by 90%"), "JSON-LD articleBody must populate thin SPA HTML");
	});

	await test("20. v1.4 hardened IPv6 SSRF, fail-closed DNS, and directory GC", async () => {
		assert.equal(isPrivateOrReservedIp("::ffff:7f00:1"), true, "Hex IPv4-mapped loopback must be blocked");
		assert.equal(isPrivateOrReservedIp("::ffff:a9fe:a9fe"), true, "Hex IPv4-mapped metadata must be blocked");
		assert.equal(isPrivateOrReservedIp("64:ff9b::127.0.0.1"), true, "NAT64 must be blocked");
		assert.equal(isPrivateOrReservedIp("2001:0:4136:e378:8000:63bf:3fff:fdd2"), true, "Teredo must be blocked");
		assert.equal(isPrivateOrReservedIp("2002:7f00:1::1"), true, "6to4 must be blocked");
		assert.equal(isPrivateOrReservedIp("fec0::1"), true, "Deprecated site-local must be blocked");
		assert.equal(isPrivateOrReservedIp("198.18.0.1"), true, "Benchmarking range must be blocked");
		assert.equal(isPrivateOrReservedIp("1.1.1.1"), false, "Public IPv4 must be allowed");
		assert.equal(isPrivateOrReservedIp("2606:4700:4700::1111"), false, "Public IPv6 must be allowed");

		const ssrfRes = await runner.execute({
			code: `
				let blockedHexMeta = false;
				try { await fetchDigest("http://[::ffff:a9fe:a9fe]/latest/meta-data/"); } catch (e) { blockedHexMeta = /metadata/i.test(String(e)); }
				let dnsFailClosed = false;
				try { await fetchDigest("https://nonexistent.codemode-test.invalid/"); } catch (e) { dnsFailClosed = /DNS resolution failed/i.test(String(e)); }
				return { blockedHexMeta, dnsFailClosed };
			`,
		});
		assert.equal(ssrfRes.isError, false, ssrfRes.text);
		const d = JSON.parse(ssrfRes.text.slice(ssrfRes.text.indexOf("{")));
		assert.equal(d.blockedHexMeta, true, "Hex IPv4-mapped metadata IP must be blocked");
		assert.equal(d.dnsFailClosed, true, "DNS failures must fail closed");

		const gcDir = path.join(tmpRoot, "gc-test");
		await fsp.mkdir(gcDir, { recursive: true });
		await fsp.writeFile(path.join(gcDir, "old.txt"), "A".repeat(200), "utf8");
		await fsp.writeFile(path.join(gcDir, "mid.txt"), "B".repeat(200), "utf8");
		await fsp.writeFile(path.join(gcDir, "keep.txt"), "C".repeat(200), "utf8");
		const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
		await fsp.utimes(path.join(gcDir, "old.txt"), oldTime, oldTime);
		const gcStats = await gcDirectoryFiles(gcDir, {
			nameRx: /\.txt$/,
			ttlMs: 24 * 3600 * 1000,
			maxTotalBytes: 250,
			maxFiles: 2,
			keepName: "keep.txt",
		});
		assert.equal(gcStats.deleted, 2, `Expected 2 evicted files, got ${gcStats.deleted}`);
		const remaining = await fsp.readdir(gcDir);
		assert.deepEqual(remaining, ["keep.txt"]);
	});

	await test("21. v1.4.1 safe defaultCwd never falls back to pluginRoot when workspace roots are empty", async () => {
		const fakeHome = path.join(tmpRoot, "fake-home");
		const fakeScratch = path.join(fakeHome, ".gemini", "antigravity", "scratch");
		await fsp.mkdir(fakeScratch, { recursive: true });
		assert.equal(resolveSafeFallbackCwd(pluginRoot, pluginRoot, fakeHome), fakeScratch);
		assert.equal(resolveSafeFallbackCwd(path.join(pluginRoot, "src"), pluginRoot, fakeHome), fakeScratch);
		assert.equal(resolveSafeFallbackCwd(workDir, pluginRoot, fakeHome), path.resolve(workDir));

		const client = new McpClient({
			name: "verify-empty-roots",
			version: "1.0.0",
			roots: [],
		});
		const transport = new StdioTransport({
			command: process.execPath,
			args: [path.join(pluginRoot, "src", "server.mjs")],
			cwd: pluginRoot,
			stderr: "pipe",
		});
		try {
			await client.connect(transport);
			const execRes = await client.callTool("execute", {
				lang: "python",
				code: "import os; print(os.getcwd())",
			});
			assert.equal(execRes.isError, undefined, execRes.content[0].text);
			const reportedCwd = execRes.content[0].text.split("\n").slice(1).join("\n").trim();
			assert.notEqual(reportedCwd.toLowerCase(), pluginRoot.toLowerCase(), `Must not run inside pluginRoot: ${reportedCwd}`);
		} finally {
			await client.close();
		}
	});

	await test("22. v1.4.1 block isolation allows `const tools = ...` and trailing comments without breaking `tools.*`", async () => {
		const r1 = await runner.execute({
			code: `// leading comment
const tools = await searchTools("read");
return { count: tools.length }; // trailing comment without newline`,
		});
		assert.equal(r1.isError, false, r1.text);
		const d1 = JSON.parse(r1.text.slice(r1.text.indexOf("{")));
		assert.ok(d1.count > 0, "Expected searchTools results");

		const r2 = await runner.execute({
			code: `const entries = await tools.ls({ path: "src" }); return entries.length; // still accesses outer tools`,
		});
		assert.equal(r2.isError, false, r2.text);
		assert.match(r2.text, /\n2$/);
	});

	await test("23. v1.4.1 McpBridge mtime hot-reloads added servers without restart while preserving live connections", async () => {
		const connectedMock = await bridge.connect("mock");
		assert.equal(connectedMock.connected, true);

		const rawCfg = JSON.parse(await fsp.readFile(mockConfigPath, "utf8"));
		rawCfg.mcpServers.mock2 = {
			command: process.execPath,
			args: [path.join(pluginRoot, "test", "mock-mcp.mjs")],
		};
		await fsp.writeFile(mockConfigPath, JSON.stringify(rawCfg), "utf8");
		// Ensure mtime visibly advances even on coarse filesystems
		const future = new Date(Date.now() + 2000);
		await fsp.utimes(mockConfigPath, future, future);

		const servers = bridge.listServers();
		assert.ok(servers.some((s) => s.name === "mock2" && s.configured), "Expected hot-reloaded mock2 in listServers()");
		assert.ok(servers.some((s) => s.name === "mock" && s.connected), "Existing live connection must remain connected");

		const echoed = await bridge.call("mock2", "echo", { message: "hot-reloaded" });
		assert.equal(echoed, "echo:hot-reloaded");
		await bridge.disconnect("mock2");
	});

	await test("24. v1.4.1 no false Python timeoutHint, raised 9.2K/9.6KB host-safe defaults, and silent maxOutputChars clamping", async () => {
		const pyInnerTimeout = await runner.execute({
			lang: "python",
			code: 'import sys; sys.stderr.write("urllib timed out after 5 seconds\\n"); sys.exit(1)',
		});
		assert.equal(pyInnerTimeout.isError, true);
		assert.doesNotMatch(pyInnerTimeout.text, /pass a higher timeoutMs/i, "Inner stderr timeout must not trigger codemode timeoutHint");

		// 7,500-char ASCII fits inline under new 9,200-char default (previously overflowed at 5,000!)
		const mediumAscii = await runner.execute({
			lang: "python",
			code: 'print("A" * 7500)',
		});
		assert.equal(mediumAscii.isError, false, mediumAscii.text);
		assert.doesNotMatch(mediumAscii.text, /full output saved to/, "7,500-char ASCII must not overflow default budget");

		// Multi-byte Cyrillic stays safely under 9,600-byte UTF-8 host truncation ceiling in default mode
		const bigCyrillic = await runner.execute({
			lang: "python",
			code: 'print("\\n".join(f"Строка {i}: подробный отчёт по диагностике системы" for i in range(180)))',
		});
		assert.equal(bigCyrillic.isError, false, bigCyrillic.text);
		assert.ok(
			Buffer.byteLength(bigCyrillic.text, "utf8") <= 9_650,
			`Default UTF-8 output exceeded host-safe cap: ${Buffer.byteLength(bigCyrillic.text, "utf8")} bytes`,
		);

		// Explicit maxOutputChars > 32,000 clamps silently in code without schema/runtime failure
		const clamped = await runner.execute({
			lang: "python",
			maxOutputChars: 50_000,
			code: 'print("B" * 28000)',
		});
		assert.equal(clamped.isError, false, clamped.text);
		assert.doesNotMatch(clamped.text, /full output saved to/, "28,000 chars should fit under raised 32,000 cap");
	});

	await test("25. v1.4.1 search_tools defaults to limit=10 and enforces 9.4KB host-safe byte cap across all detail modes", async () => {
		// Create a fat-schema cache fixture with 35 tools to stress summary / signatures / full modes
		const stressDir = path.join(mockCacheRoot, "stress");
		await fsp.mkdir(stressDir, { recursive: true });
		for (let i = 0; i < 35; i++) {
			await fsp.writeFile(
				path.join(stressDir, `op_${String(i).padStart(2, "0")}.json`),
				JSON.stringify({
					name: `op_${String(i).padStart(2, "0")}`,
					description: `Кириллица и подробное описание инструмента номер ${i} `.repeat(5),
					inputSchema: {
						type: "object",
						properties: Object.fromEntries(
							Array.from({ length: 18 }, (_, p) => [`param_${p}`, { type: "string", description: "Long parameter description ".repeat(4) }]),
						),
					},
				}),
				"utf8",
			);
		}
		const future = new Date(Date.now() + 4000);
		await fsp.utimes(mockCacheRoot, future, future);

		const defaultMatches = searchEngine.searchTools("", { namespace: "stress" });
		assert.equal(defaultMatches.length, 10, `Expected default searchTools limit=10, got ${defaultMatches.length}`);

		for (const detail of ["summary", "signatures", "full"]) {
			const report = searchEngine.formatSearchReport({ query: "", namespace: "stress", detail, limit: 35 });
			const bytes = Buffer.byteLength(report, "utf8");
			assert.ok(bytes <= 9_400, `formatSearchReport(detail=${detail}) exceeded 9,400B host-safe cap: ${bytes}B`);
			assert.ok(report.includes("Matched 35 tool(s)"), `Expected header in detail=${detail}`);
		}
	});
} finally {
	await bridge.disconnectAll();
	await fsp.rm(tmpRoot, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
	process.exit(1);
}
