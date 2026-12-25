import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
	RootsListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { McpBridge } from "./mcp-bridge.mjs";
import { CodeModeRunner } from "./sandbox.mjs";
import { ToolSearchEngine } from "./search.mjs";
import { buildLocalTools, resolveSafeFallbackCwd } from "./tools-local.mjs";

const EXECUTE_DESCRIPTION = [
	"Run multi-step JavaScript (default) inside a sandboxed Pi 1.0 QuickJS WASM VM with Claude Code `$` shell/file ergonomics, or set `lang: \"python\"` to run raw Python directly via UTF-8 stdin with zero JS escaping (safe for backticks and `${}`).",
	"Input `code` is raw JS or Python (no markdown fences; JS supports top-level `await` & `return`).",
	'Optional line 1 directive: `// @options: {"max_output_tokens": 4000, "timeout_ms": 60000}`.',
	"Globals: `` $`cmd ${arg}` `` (.text(), .json(), .lines(), .nothrow(), .cwd(), .timeout(), .env(), $.pwsh),",
	"read(path, opts?), readJson(path), write(path, content, opts?), edit(path, oldText, newText, opts?),",
	"ls(dir?), glob(pattern, opts?), grep(pattern, opts?), bash(cmd, opts?), pwsh(cmd, opts?), python(code, opts?)/py(...),",
	"fetchDigest(url, opts?), digest(text, opts?), compact(text, opts?),",
	"tools.<name>(args), ALL_TOOLS, searchTools(q, opts?), describeTool(name), describeNamespace(ns),",
	"text(val), image(val), console.*, exit(), store(k, v)/load(k),",
	"mcp.{listServers,connect,disconnect,call,listResources,readResource}.",
	"All file/shell/mcp globals are async (always await). Only text()/console.* or returned output reaches context.",
].join(" ");

const SEARCH_DESCRIPTION = [
	"Zero-spawn BM25 search across local Code Mode helpers and all cached/connected Antigravity MCP tools",
	"(from mcp_config.json, cached Antigravity schemas, and codemode-mcp.json servers).",
	"Returns TypeScript signatures and usage examples without loading schemas into the main prompt.",
].join(" ");

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let currentRoots = [];
let rootsChecked = false;
let defaultCwd = resolveSafeFallbackCwd(process.cwd(), PLUGIN_ROOT, os.homedir());

function applyRootsList(roots) {
	if (!Array.isArray(roots) || roots.length === 0) return;
	const resolved = [];
	for (const root of roots) {
		if (!root?.uri || !/^file:/i.test(root.uri)) continue;
		try {
			const fsPath = fileURLToPath(root.uri);
			if (fs.existsSync(fsPath)) {
				resolved.push({ uri: root.uri, name: root.name, path: fsPath });
			}
		} catch {
			// Ignore malformed URI
		}
	}
	if (resolved.length > 0) {
		currentRoots = resolved.map(({ uri, name }) => ({ uri, ...(name ? { name } : {}) }));
		defaultCwd = resolved[0].path;
	}
}

const mcpBridge = new McpBridge({
	getRoots: () => currentRoots,
	getDefaultCwd: () => defaultCwd,
});
const { specs: localSpecs } = buildLocalTools(() => defaultCwd);
const searchEngine = new ToolSearchEngine({ localSpecs, mcpBridge });
const runner = new CodeModeRunner({
	mcpBridge,
	searchEngine,
	getDefaultCwd: () => defaultCwd,
});

const server = new Server(
	{ name: "codemode-repl", version: "1.4.1" },
	{ capabilities: { tools: {} } },
);

async function refreshClientRoots() {
	rootsChecked = true;
	try {
		const caps = server.getClientCapabilities();
		if (!caps?.roots) return;
		const res = await server.listRoots(undefined, { timeout: 1000 });
		applyRootsList(res?.roots);
	} catch {
		// Non-fatal if client doesn't answer roots/list within 1s
	}
}

server.oninitialized = () => {
	void refreshClientRoots();
};

server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
	void refreshClientRoots();
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: [
		{
			name: "execute",
			description: EXECUTE_DESCRIPTION,
			inputSchema: {
				type: "object",
				properties: {
					code: {
						type: "string",
						description: "Raw JavaScript (default) or Python (when lang='python') script body; no markdown fences.",
					},
					lang: {
						type: "string",
						enum: ["js", "python"],
						description: "Execution language: 'js' (default QuickJS WASM sandbox) or 'python' (direct UTF-8 Python stdin without JS String.raw escaping).",
					},
					args: {
						type: "array",
						items: { type: "string" },
						description: "Optional sys.argv arguments passed when lang='python'.",
					},
					cwd: {
						type: "string",
						description: "Working directory override (defaults to active workspace root, or a safe scratch/home fallback when no workspace is open).",
					},
					timeoutMs: {
						type: "integer",
						minimum: 100,
						description: "Execution deadline in ms (default 60000, auto-clamped up to 300000).",
					},
					maxOutputChars: {
						type: "integer",
						minimum: 120,
						description: "Max inline characters before overflowing to a temp file (default 9200 / 9.6KB UTF-8 host-safe ceiling; explicit values auto-clamped up to 32000).",
					},
				},
				required: ["code"],
			},
		},
		{
			name: "search_tools",
			description: SEARCH_DESCRIPTION,
			inputSchema: {
				type: "object",
				properties: {
					query: {
						type: "string",
						description: "Keyword or natural-language query (omit or empty to list tools).",
					},
					namespace: {
						type: "string",
						description: "Optional namespace or MCP server filter (e.g., fs, shell, mcp, codemode, or an MCP server name).",
					},
					detail: {
						type: "string",
						enum: ["summary", "signatures", "full"],
						description: "Output detail level (default: signatures).",
					},
					limit: {
						type: "integer",
						minimum: 1,
						description: "Maximum tools to return (default: 10, auto-clamped up to 100).",
					},
				},
			},
		},
	],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
	const { name, arguments: args = {} } = request.params;

	if (name === "search_tools") {
		try {
			const report = searchEngine.formatSearchReport({
				query: typeof args.query === "string" ? args.query : "",
				namespace: typeof args.namespace === "string" ? args.namespace : undefined,
				detail: typeof args.detail === "string" ? args.detail : "signatures",
				limit: args.limit,
			});
			return { content: [{ type: "text", text: report }] };
		} catch (error) {
			return {
				content: [{ type: "text", text: `search_tools error: ${error.message}` }],
				isError: true,
			};
		}
	}

	if (name === "execute") {
		if (typeof args.code !== "string" || args.code.trim() === "") {
			return {
				content: [{ type: "text", text: "execute requires a non-empty `code` JavaScript string." }],
				isError: true,
			};
		}
		if (!rootsChecked && currentRoots.length === 0) {
			await refreshClientRoots();
		}
		const runRes = await runner.execute({
			code: args.code,
			lang: typeof args.lang === "string" ? args.lang : "js",
			args: Array.isArray(args.args) ? args.args : undefined,
			cwd: typeof args.cwd === "string" ? path.resolve(defaultCwd, args.cwd) : undefined,
			timeoutMs: args.timeoutMs,
			maxOutputChars: args.maxOutputChars,
		});
		const content = [{ type: "text", text: runRes.text }];
		for (const img of runRes.images) {
			content.push({ type: "image", data: img.data, mimeType: img.mimeType });
		}
		return {
			content,
			...(runRes.isError ? { isError: true } : {}),
		};
	}

	return {
		content: [{ type: "text", text: `Unknown tool: ${name}` }],
		isError: true,
	};
});

let shuttingDown = false;
async function shutdown(exitCode = 0) {
	if (shuttingDown) return;
	shuttingDown = true;
	await mcpBridge.disconnectAll().catch(() => {});
	await server.close().catch(() => {});
	process.exit(exitCode);
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
process.stdin.on("end", () => void shutdown(0));

const transport = new StdioServerTransport();
await server.connect(transport);
