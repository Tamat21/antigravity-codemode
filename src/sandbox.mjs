import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	CodemodeSandbox,
	loadQuickJSWasm,
	parseCodemodeSource,
} from "@earendil-works/pi-codemode";
import { formatSmartOverflow } from "./digest.mjs";
import { buildLocalTools } from "./tools-local.mjs";
import { gcDirectoryFiles } from "./web.mjs";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OUTPUT_CHARS = 9_200;
const DEFAULT_MAX_OUTPUT_BYTES = 9_600;
const MAX_OUTPUT_CHARS_CAP = 32_000;
const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

// Pre-warm QuickJS WASM compilation in the background so the first execute() is fast.
const wasmPromise = loadQuickJSWasm();
wasmPromise.catch(() => undefined);

// Single-line Claude Code `$` and `$.pwsh` shell template helper injected before user code.
// Preserves user line numbers and works cleanly under QuickJS built-in lockdown().
const DOLLAR_PRELUDE =
	'const __ag_eb=(v)=>{if(Array.isArray(v))return v.map(__ag_eb).join(" ");if(v===null||v===undefined)return "\'\'";return "\'"+String(v).replace(/\'/g,"\'\\\\\'\'")+"\'";};' +
	'const __ag_ep=(v)=>{if(Array.isArray(v))return v.map(__ag_ep).join(" ");if(v===null||v===undefined)return "\'\'";return "\'"+String(v).replace(/\'/g,"\'\'")+"\'";};' +
	'const __ag_sh=(runner,esc)=>{const mk=(cmd,opts={},prev=null)=>{if(prev)prev.superseded=true;const st={superseded:false};let p;const run=()=>{if(!p)p=Promise.resolve().then(async()=>{const r=await runner({command:cmd,...opts});if(r.exitCode!==0&&!opts.nothrow){const e=new Error("Command failed (exit "+r.exitCode+"): "+(r.stderr||r.stdout||"").trim().slice(0,300));e.exitCode=r.exitCode;e.stdout=r.stdout;e.stderr=r.stderr;throw e;}return r;});return p;};const ch={cwd:(d)=>mk(cmd,{...opts,cwd:d},st),timeout:(ms)=>mk(cmd,{...opts,timeoutMs:ms},st),env:(e)=>mk(cmd,{...opts,env:{...(opts.env||{}),...e}},st),nothrow:(v=true)=>mk(cmd,{...opts,nothrow:v},st),quiet:()=>ch,text:()=>run().then((r)=>r.stdout),json:()=>run().then((r)=>JSON.parse(r.stdout)),lines:()=>run().then((r)=>{const s=r.stdout.replace(/\\r\\n/g,"\\n").replace(/\\n$/,"");return s===""?[]:s.split("\\n");}),then:(a,b)=>run().then(a,b),catch:(b)=>run().catch(b),finally:(f)=>run().finally(f)};Promise.resolve().then(()=>{if(!st.superseded)run().catch(()=>{});});return ch;};return (s,...v)=>{if(Array.isArray(s)&&Array.isArray(s.raw)){let out=s[0];for(let i=0;i<v.length;i++)out+=esc(v[i])+s[i+1];return mk(out);}return mk(String(s),typeof v[0]==="object"&&v[0]?v[0]:{});};};' +
	"const $=__ag_sh(tools.bash,__ag_eb);$.pwsh=__ag_sh(tools.pwsh,__ag_ep);";

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatValue(val) {
	if (typeof val === "string") return val;
	try {
		const compact = JSON.stringify(val);
		if (compact === undefined) return String(val);
		return compact.length <= 250 ? JSON.stringify(val, null, 2) : compact;
	} catch {
		return String(val);
	}
}

let overflowWriteSeq = 0;
let lastOverflowGcAt = 0;

async function persistOverflowText(fullText) {
	const dir = path.join(os.tmpdir(), "agy-codemode");
	await fsp.mkdir(dir, { recursive: true });
	const fileName = `out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`;
	const filePath = path.join(dir, fileName);
	await fsp.writeFile(filePath, fullText, "utf8");
	overflowWriteSeq++;
	const now = Date.now();
	if (overflowWriteSeq % 16 === 0 || now - lastOverflowGcAt >= 5 * 60 * 1000) {
		lastOverflowGcAt = now;
		void gcDirectoryFiles(dir, {
			nameRx: /^(?:out-[\w-]+\.txt|cmd-[\w-]+\.log)$/i,
			now,
			ttlMs: 24 * 60 * 60 * 1000,
			maxTotalBytes: 64 * 1024 * 1024,
			maxFiles: 256,
			keepName: fileName,
		});
	}
	return filePath;
}

async function truncateWithOverflow(text, maxChars, maxBytes = null) {
	const withinChars = text.length <= maxChars;
	const withinBytes = !maxBytes || Buffer.byteLength(text, "utf8") <= maxBytes;
	if (withinChars && withinBytes) return text;

	let savedPath = "";
	try {
		savedPath = await persistOverflowText(text);
	} catch {
		// Best effort
	}

	let effectiveChars = maxChars;
	if (maxBytes) {
		const rawBytes = Buffer.byteLength(text, "utf8");
		if (rawBytes > maxBytes) {
			const bytesPerChar = rawBytes / Math.max(1, text.length);
			effectiveChars = Math.min(effectiveChars, Math.max(240, Math.floor((maxBytes - 80) / bytesPerChar)));
		}
	}

	let out = formatSmartOverflow(text, effectiveChars, savedPath);
	if (maxBytes) {
		for (let pass = 0; pass < 2 && Buffer.byteLength(out, "utf8") > maxBytes; pass++) {
			const outBytes = Buffer.byteLength(out, "utf8");
			effectiveChars = Math.max(200, Math.floor(effectiveChars * (maxBytes / outBytes) * 0.94));
			out = formatSmartOverflow(text, effectiveChars, savedPath);
		}
	}
	return out;
}

/**
 * Sandboxed Code Mode execution runner backed by `@earendil-works/pi-codemode` QuickJS WASM.
 */
export class CodeModeRunner {
	constructor({ mcpBridge, searchEngine, getDefaultCwd }) {
		this.mcpBridge = mcpBridge;
		this.searchEngine = searchEngine;
		this.getDefaultCwd = getDefaultCwd ?? (() => process.cwd());
		this.store = {};
	}

	async execute({ code, lang = "js", args: pyArgs, cwd, timeoutMs, maxOutputChars } = {}) {
		const startedAt = Date.now();
		const activeCwd = cwd ? path.resolve(this.getDefaultCwd(), cwd) : this.getDefaultCwd();
		if (!fs.existsSync(activeCwd)) {
			return {
				text: `Script failed (0ms, 0 calls)\nScript error: Error: Working directory does not exist: ${activeCwd}`,
				images: [],
				isError: true,
				rawResult: null,
			};
		}

		const mode = typeof lang === "string" ? lang.trim().toLowerCase() : "js";
		if (mode === "python" || mode === "py") {
			const effectiveTimeoutMs = Math.min(
				MAX_TIMEOUT_MS,
				Math.max(100, Number(timeoutMs ?? DEFAULT_TIMEOUT_MS)),
			);
			const explicitLimit = Number.isFinite(Number(maxOutputChars)) && Number(maxOutputChars) > 0;
			const charLimit = explicitLimit
				? Math.min(MAX_OUTPUT_CHARS_CAP, Math.max(120, Number(maxOutputChars)))
				: DEFAULT_MAX_OUTPUT_CHARS;

			const { specs: localSpecs } = buildLocalTools(() => activeCwd);
			const pythonSpec = localSpecs.find((s) => s.name === "python");
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs + 1000);
			let pyRes;
			try {
				pyRes = await pythonSpec.run(
					{
						code: typeof code === "string" ? code : "",
						...(Array.isArray(pyArgs) ? { args: pyArgs.map(String) } : {}),
						cwd: activeCwd,
						timeoutMs: effectiveTimeoutMs,
					},
					{ signal: controller.signal },
				);
			} catch (error) {
				const wallMs = Date.now() - startedAt;
				const msg = error?.message || String(error);
				const timeoutHint = /timed out/i.test(msg)
					? "\nHint: For long installs, builds, or test suites (>45s), pass a higher timeoutMs (up to 300000) or use run_command directly."
					: "";
				return {
					text: `Python failed (${wallMs}ms)\nScript error: ${msg}${timeoutHint}`,
					images: [],
					isError: true,
					rawResult: null,
				};
			} finally {
				clearTimeout(timer);
			}

			const wallMs = Date.now() - startedAt;
			const ok = pyRes.exitCode === 0;
			const header = `${ok ? "Python completed" : "Python failed"} (${wallMs}ms, exit ${pyRes.exitCode})`;
			const sections = [];
			if (pyRes.stdout) sections.push(pyRes.stdout.replace(/\r\n/g, "\n").trimEnd());
			if (pyRes.stderr) {
				const stderrClean = pyRes.stderr.replace(/\r\n/g, "\n").trimEnd();
				sections.push(`<stderr>\n${stderrClean}\n</stderr>`);
			}
			const defaultByteBudget = explicitLimit ? null : Math.max(256, DEFAULT_MAX_OUTPUT_BYTES - Buffer.byteLength(header, "utf8") - 1);
			const body = await truncateWithOverflow(sections.join("\n\n"), charLimit, defaultByteBudget);
			return {
				text: body ? `${header}\n${body}` : header,
				images: [],
				isError: !ok,
				rawResult: pyRes,
			};
		}

		let parsed;
		try {
			parsed = parseCodemodeSource(typeof code === "string" ? code : "");
		} catch (error) {
			return {
				text: `Script failed (0ms, 0 calls)\nScript error: ${error.name}: ${error.message}`,
				images: [],
				isError: true,
				rawResult: null,
			};
		}

		const effectiveTimeoutMs = Math.min(
			MAX_TIMEOUT_MS,
			Math.max(100, Number(parsed.options.timeoutMs ?? timeoutMs ?? DEFAULT_TIMEOUT_MS)),
		);

		let charLimit = DEFAULT_MAX_OUTPUT_CHARS;
		let explicitLimit = false;
		if (parsed.options.maxOutputTokens !== undefined) {
			charLimit = Math.min(MAX_OUTPUT_CHARS_CAP, Math.max(120, parsed.options.maxOutputTokens * 4));
			explicitLimit = true;
		} else if (Number.isFinite(Number(maxOutputChars)) && Number(maxOutputChars) > 0) {
			charLimit = Math.min(MAX_OUTPUT_CHARS_CAP, Math.max(120, Number(maxOutputChars)));
			explicitLimit = true;
		}

		const { tools: localTools, globals: localGlobals } = buildLocalTools(() => activeCwd);
		const dynamicMcpTools = this.mcpBridge.getDynamicTools();

		const gatewayGlobals = [
			{
				name: "searchTools",
				description: "Search local and MCP tools via BM25.",
				spread: true,
				execute: (args) => {
					const [qOrObj, opts] = args;
					if (isPlainObject(qOrObj)) {
						return this.searchEngine.searchTools(qOrObj.query ?? "", qOrObj);
					}
					return this.searchEngine.searchTools(qOrObj ?? "", isPlainObject(opts) ? opts : {});
				},
			},
			{
				name: "describeTool",
				description: "Describe a tool and render its TypeScript signature.",
				spread: true,
				execute: ([name]) => this.searchEngine.describeTool(name),
			},
			{
				name: "describeNamespace",
				description: "Describe a tool namespace or MCP server.",
				spread: true,
				execute: ([name]) => this.searchEngine.describeNamespace(name),
			},
			{
				name: "mcp.listServers",
				description: "List configured and cached MCP servers.",
				spread: true,
				execute: () => this.mcpBridge.listServers(),
			},
			{
				name: "mcp.connect",
				description: "Connect lazily to a configured MCP server.",
				spread: true,
				execute: ([arg]) =>
					this.mcpBridge.connect(isPlainObject(arg) ? arg.server : arg),
			},
			{
				name: "mcp.disconnect",
				description: "Disconnect a live MCP server.",
				spread: true,
				execute: ([arg]) =>
					this.mcpBridge.disconnect(isPlainObject(arg) ? arg.server : arg),
			},
			{
				name: "mcp.call",
				description: "Invoke a tool on a configured MCP server (auto-connecting lazily).",
				spread: true,
				execute: (args, ctx) => {
					if (args.length === 1 && isPlainObject(args[0])) {
						const { server, tool, args: toolArgs } = args[0];
						return this.mcpBridge.call(server, tool, toolArgs ?? {}, ctx.signal);
					}
					return this.mcpBridge.call(args[0], args[1], args[2] ?? {}, ctx.signal);
				},
			},
			{
				name: "mcp.listResources",
				description: "List MCP resources from a server.",
				spread: true,
				execute: ([arg], ctx) =>
					this.mcpBridge.listResources(isPlainObject(arg) ? arg.server : arg, ctx.signal),
			},
			{
				name: "mcp.readResource",
				description: "Read an MCP resource URI from a server.",
				spread: true,
				execute: (args, ctx) => {
					if (args.length === 1 && isPlainObject(args[0])) {
						return this.mcpBridge.readResource(args[0].server, args[0].uri, ctx.signal);
					}
					return this.mcpBridge.readResource(args[0], args[1], ctx.signal);
				},
			},
		];

		let globalCallCount = 0;
		const countedGlobals = [...localGlobals, ...gatewayGlobals].map((g) => ({
			...g,
			execute: (...execArgs) => {
				globalCallCount += 1;
				return g.execute(...execArgs);
			},
		}));

		const sandbox = new CodemodeSandbox({
			wasm: wasmPromise,
			tools: [...localTools, ...dynamicMcpTools],
			globals: countedGlobals,
			timeoutMs: effectiveTimeoutMs,
			memoryLimitBytes: MEMORY_LIMIT_BYTES,
		});

		// Block-scope user code so `const tools = ...` shadows the outer sandbox parameter cleanly
		// while preserving line 1 alignment and terminating any trailing `//` comment before `}`.
		const wrappedCode = `${DOLLAR_PRELUDE} {${parsed.code}\n}`;

		let result;
		try {
			result = await sandbox.execute(wrappedCode, {
				timeoutMs: effectiveTimeoutMs,
				store: { ...this.store },
			});
		} finally {
			await sandbox.close();
		}

		if (result.ok && result.storeWrites) {
			for (const [key, val] of Object.entries(result.storeWrites.set ?? {})) {
				this.store[key] = val;
			}
			for (const key of result.storeWrites.delete ?? []) {
				delete this.store[key];
			}
		}

		const wallMs = Date.now() - startedAt;
		const callCount = (Array.isArray(result.calls) ? result.calls.length : 0) + globalCallCount;
		const header = `${result.ok ? "Script completed" : "Script failed"} (${wallMs}ms, ${callCount} call${callCount === 1 ? "" : "s"})`;

		const textItems = [];
		const consoleLines = [];
		const images = [];

		for (const item of result.output ?? []) {
			if (item.type === "text") {
				if (item.console) {
					consoleLines.push(item.text);
				} else {
					textItems.push(item.text);
				}
			} else if (item.type === "image") {
				images.push({ type: "image", data: item.data, mimeType: item.mimeType });
			}
		}

		if (result.ok && result.value !== undefined) {
			textItems.push(formatValue(result.value));
		}

		const bodySections = [];
		if (textItems.length === 1) {
			bodySections.push(textItems[0]);
		} else if (textItems.length > 1) {
			textItems.forEach((txt, idx) => {
				bodySections.push(`==> text ${idx + 1}/${textItems.length} <==\n${txt}`);
			});
		}

		if (consoleLines.length > 0) {
			bodySections.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
		}

		if (!result.ok && result.error) {
			const prefix = result.error.name ? `${result.error.name}: ` : "";
			const stack = result.error.stack ? `\n${result.error.stack}` : "";
			const awaitHint = /not a function/i.test(result.error.message || "")
				? "\nHint: All Code Mode globals (read, write, edit, ls, glob, grep, bash, pwsh, python, fetchDigest, digest, compact, mcp.*) are async and return Promises — did you forget 'await'?"
				: "";
			const isDeadlineTimeout =
				/^(?:Execution timed out|Command timed out after \d+ms)/i.test(result.error.message || "") ||
				(/timed out/i.test(result.error.message || "") && wallMs >= effectiveTimeoutMs * 0.9);
			const timeoutHint = isDeadlineTimeout
				? "\nHint: For long installs, builds, or test suites (>45s), pass a higher timeoutMs (up to 300000) or use run_command directly."
				: "";
			bodySections.push(`Script error: ${prefix}${result.error.message}${stack}${awaitHint}${timeoutHint}`);
		}

		const defaultByteBudget = explicitLimit ? null : Math.max(256, DEFAULT_MAX_OUTPUT_BYTES - Buffer.byteLength(header, "utf8") - 1);
		const body = await truncateWithOverflow(bodySections.join("\n\n"), charLimit, defaultByteBudget);
		const fullResponse = body ? `${header}\n${body}` : header;

		return {
			text: fullResponse,
			images,
			isError: !result.ok,
			rawResult: result,
		};
	}
}
