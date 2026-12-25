import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	McpClient,
	StdioTransport,
	StreamableHttpTransport,
	normalizeMcpInputSchema,
} from "@earendil-works/pi-mcp";

const SELF_SERVER_RX = /^(?:repl|codemode|code-mode|codemode_repl|antigravity-codemode|antigravity_codemode_repl)$/i;

function isExcludedServer(name, cfg) {
	if (SELF_SERVER_RX.test(name)) return true;
	const serialized = JSON.stringify(cfg?.args ?? "");
	return /plugins[\\/][^\\/"]*codemode/i.test(serialized);
}

function readJsonSafe(filePath) {
	try {
		if (!fs.existsSync(filePath)) return null;
		return JSON.parse(fs.readFileSync(filePath, "utf8"));
	} catch (error) {
		console.error(`[codemode] Failed to parse ${filePath}: ${error.message}`);
		return null;
	}
}

function normalizeSchema(raw) {
	const candidate = raw?.inputSchema ?? raw?.parameters;
	if (!candidate || typeof candidate !== "object") {
		return { type: "object", properties: {} };
	}
	try {
		return normalizeMcpInputSchema(candidate);
	} catch {
		return candidate;
	}
}

function extractMcpToolResult(result) {
	if (!result || typeof result !== "object") return result;
	const textBlocks = Array.isArray(result.content)
		? result.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text)
		: [];
	const combinedText = textBlocks.join("\n");

	if (result.isError) {
		throw new Error(combinedText || "MCP tool returned an error");
	}
	if (result.structuredContent !== undefined) {
		return result.structuredContent;
	}
	if (Array.isArray(result.content) && result.content.some((c) => c?.type === "image")) {
		return result.content;
	}
	if (textBlocks.length === 1) {
		const trimmed = combinedText.trim();
		if (
			(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
			(trimmed.startsWith("[") && trimmed.endsWith("]"))
		) {
			try {
				return JSON.parse(trimmed);
			} catch {
				// Return raw text if not valid JSON
			}
		}
		return combinedText;
	}
	if (textBlocks.length > 1) return combinedText;
	return result;
}

/**
 * Lazy MCP Gateway backed by `@earendil-works/pi-mcp`.
 * Indexes cached Antigravity tool schemas without spawning child processes and connects
 * downstream servers on demand via stdio or Streamable HTTP.
 */
export class McpBridge {
	#lastConfigSignature = "";

	constructor(options = {}) {
		const home = os.homedir();
		const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

		this.configSources = options.configSources ?? [
			{ path: path.join(home, ".gemini", "antigravity", "mcp_config.json"), source: "antigravity" },
			{ path: path.join(home, ".gemini", "config", "mcp_config.json"), source: "antigravity" },
			{ path: path.join(home, ".gemini", "config", "codemode-mcp.json"), source: "user-codemode" },
			{ path: path.join(pluginRoot, "codemode-mcp.json"), source: "plugin-codemode" },
		];
		this.cacheDir = options.cacheDir ?? path.join(home, ".gemini", "antigravity", "mcp");
		this.servers = new Map();
		this.pool = new Map();
		this.connecting = new Map();
		this.schemaIndex = new Map();
		this.getRoots = options.getRoots ?? (() => []);
		this.getDefaultCwd = options.getDefaultCwd ?? (() => process.cwd());

		this.reloadConfigsAndCache();
	}

	#computeConfigSignature() {
		const parts = [];
		for (const { path: cfgPath } of this.configSources) {
			try {
				const st = fs.statSync(cfgPath);
				parts.push(`${cfgPath}:${st.mtimeMs}:${st.size}`);
			} catch {
				parts.push(`${cfgPath}:missing`);
			}
		}
		try {
			const st = fs.statSync(this.cacheDir);
			parts.push(`cache:${st.mtimeMs}`);
			for (const dirent of fs.readdirSync(this.cacheDir, { withFileTypes: true })) {
				if (!dirent.isDirectory()) continue;
				try {
					const subSt = fs.statSync(path.join(this.cacheDir, dirent.name));
					parts.push(`sub:${dirent.name}:${subSt.mtimeMs}`);
				} catch {
					// Ignore transient subdir removal
				}
			}
		} catch {
			parts.push("cache:missing");
		}
		return parts.join("|");
	}

	refreshIfStale() {
		const sig = this.#computeConfigSignature();
		if (sig !== this.#lastConfigSignature) {
			this.reloadConfigsAndCache();
			return true;
		}
		return false;
	}

	reloadConfigsAndCache() {
		this.#lastConfigSignature = this.#computeConfigSignature();
		this.servers.clear();
		this.schemaIndex.clear();

		for (const { path: cfgPath, source } of this.configSources) {
			const data = readJsonSafe(cfgPath);
			const map = data?.mcpServers;
			if (!map || typeof map !== "object") continue;
			for (const [name, cfg] of Object.entries(map)) {
				if (!cfg || typeof cfg !== "object" || cfg.disabled === true) continue;
				if (isExcludedServer(name, cfg)) continue;
				const transportType = cfg.url || cfg.serverUrl ? "http" : cfg.command ? "stdio" : null;
				if (!transportType) continue;
				this.servers.set(name, { name, source, transport: transportType, config: cfg });
			}
		}

		if (fs.existsSync(this.cacheDir)) {
			let folders = [];
			try {
				folders = fs.readdirSync(this.cacheDir, { withFileTypes: true });
			} catch {
				folders = [];
			}
			for (const dirent of folders) {
				if (!dirent.isDirectory()) continue;
				const folderName = dirent.name;
				if (SELF_SERVER_RX.test(folderName) || folderName === "codemode_repl") continue;

				const serverDir = path.join(this.cacheDir, folderName);
				let files = [];
				try {
					files = fs.readdirSync(serverDir).filter((f) => f.endsWith(".json"));
				} catch {
					continue;
				}
				const toolsMap = new Map();
				for (const file of files) {
					const toolDoc = readJsonSafe(path.join(serverDir, file));
					if (!toolDoc?.name) continue;
					toolsMap.set(toolDoc.name, {
						name: toolDoc.name,
						description: typeof toolDoc.description === "string" ? toolDoc.description : "",
						inputSchema: normalizeSchema(toolDoc),
						source: "cache",
					});
				}
				if (toolsMap.size > 0) {
					this.schemaIndex.set(folderName, toolsMap);
				}
			}
		}

		// Preserve live connected server schemas across config/cache hot-reloads
		for (const [name, live] of this.pool.entries()) {
			if (live?.tools) {
				this.schemaIndex.set(name, live.tools);
			}
		}
	}

	listServers() {
		this.refreshIfStale();
		const names = new Set([...this.servers.keys(), ...this.schemaIndex.keys()]);
		const out = [];
		for (const name of [...names].sort()) {
			const cfg = this.servers.get(name);
			const live = this.pool.get(name);
			const cached = this.schemaIndex.get(name);
			out.push({
				name,
				source: cfg?.source ?? "cache-only",
				transport: cfg?.transport ?? "unknown",
				configured: Boolean(cfg),
				connected: Boolean(live),
				cachedToolCount: cached ? cached.size : 0,
				liveToolCount: live ? live.tools.size : 0,
			});
		}
		return out;
	}

	getAllIndexedTools() {
		this.refreshIfStale();
		const items = [];
		for (const [server, toolsMap] of this.schemaIndex.entries()) {
			const live = this.pool.has(server);
			const cfg = this.servers.get(server);
			for (const tool of toolsMap.values()) {
				items.push({
					server,
					name: tool.name,
					fullName: `mcp__${server}__${tool.name}`,
					description: tool.description,
					inputSchema: tool.inputSchema,
					connected: live,
					configured: Boolean(cfg),
				});
			}
		}
		return items;
	}

	async connect(serverName) {
		this.refreshIfStale();
		const existing = this.pool.get(serverName);
		if (existing) {
			return {
				server: serverName,
				connected: true,
				toolCount: existing.tools.size,
				tools: [...existing.tools.keys()],
			};
		}

		if (this.connecting.has(serverName)) {
			return this.connecting.get(serverName);
		}

		const promise = this.#connectImpl(serverName).finally(() => {
			this.connecting.delete(serverName);
		});
		this.connecting.set(serverName, promise);
		return promise;
	}

	async #connectImpl(serverName) {
		const entry = this.servers.get(serverName);
		if (!entry) {
			throw new Error(
				`MCP server '${serverName}' is not configured in mcp_config.json or codemode-mcp.json`,
			);
		}

		const { config } = entry;
		const transport =
			entry.transport === "http"
				? new StreamableHttpTransport({
						url: config.url ?? config.serverUrl,
						headers: config.headers,
					})
				: new StdioTransport({
						command: config.command,
						args: Array.isArray(config.args) ? config.args : [],
						env: config.env && typeof config.env === "object" ? config.env : undefined,
						cwd: config.cwd || this.getDefaultCwd(),
						inheritEnv: true,
						stderr: "pipe",
					});

		const client = new McpClient({
			name: "agy-codemode-gateway",
			version: "1.0.0",
			requestTimeoutMs: Number(config.timeout) > 0 ? Number(config.timeout) : 60_000,
			roots: () => this.getRoots(),
		});

		client.onClose(() => {
			const current = this.pool.get(serverName);
			if (current?.client === client) {
				this.pool.delete(serverName);
			}
		});
		client.onError((err) => {
			console.error(`[codemode] MCP client error (${serverName}): ${err.message}`);
		});

		try {
			await client.connect(transport);
			const liveToolsList = await client.listTools();
			const toolsMap = new Map();
			for (const t of liveToolsList) {
				toolsMap.set(t.name, {
					name: t.name,
					description: typeof t.description === "string" ? t.description : "",
					inputSchema: normalizeSchema(t),
					source: "live",
				});
			}
			this.pool.set(serverName, {
				client,
				transport,
				tools: toolsMap,
				connectedAt: Date.now(),
			});
			this.schemaIndex.set(serverName, toolsMap);

			return {
				server: serverName,
				connected: true,
				toolCount: toolsMap.size,
				tools: [...toolsMap.keys()],
			};
		} catch (error) {
			try {
				await client.close();
			} catch {
				// Ignore cleanup failure
			}
			throw new Error(`Failed to connect MCP server '${serverName}': ${error.message}`);
		}
	}

	async disconnect(serverName) {
		const live = this.pool.get(serverName);
		if (!live) return { server: serverName, disconnected: false };
		this.pool.delete(serverName);
		try {
			await live.client.close();
		} catch {
			// Ignore close error
		}
		return { server: serverName, disconnected: true };
	}

	async disconnectAll() {
		const names = [...this.pool.keys()];
		await Promise.allSettled(names.map((name) => this.disconnect(name)));
	}

	async call(serverName, toolName, args = {}, signal) {
		if (typeof serverName !== "string" || !serverName) {
			throw new Error("mcp.call requires serverName");
		}
		if (typeof toolName !== "string" || !toolName) {
			throw new Error("mcp.call requires toolName");
		}
		if (!this.pool.has(serverName)) {
			await this.connect(serverName);
		}
		const live = this.pool.get(serverName);
		if (!live) {
			throw new Error(`MCP server '${serverName}' is not connected`);
		}
		const result = await live.client.callTool(toolName, args ?? {}, { signal });
		return extractMcpToolResult(result);
	}

	async listResources(serverName, signal) {
		if (!this.pool.has(serverName)) {
			await this.connect(serverName);
		}
		const live = this.pool.get(serverName);
		return live.client.listResources({ signal });
	}

	async readResource(serverName, uri, signal) {
		if (!this.pool.has(serverName)) {
			await this.connect(serverName);
		}
		const live = this.pool.get(serverName);
		return live.client.readResource(uri, { signal });
	}

	/**
	 * Build CodemodeTool bindings for live connected servers and codemode-exclusive servers
	 * so scripts can invoke `tools.mcp__<server>__<tool>(args)` directly.
	 */
	getDynamicTools() {
		this.refreshIfStale();
		const dynamic = [];
		const targetServers = new Set(this.pool.keys());
		for (const [name, entry] of this.servers.entries()) {
			if (entry.source !== "antigravity") targetServers.add(name);
		}

		for (const serverName of targetServers) {
			const toolsMap = this.pool.get(serverName)?.tools ?? this.schemaIndex.get(serverName);
			if (!toolsMap) continue;
			for (const t of toolsMap.values()) {
				dynamic.push({
					name: `mcp__${serverName}__${t.name}`,
					namespace: serverName,
					description: t.description,
					inputSchema: t.inputSchema,
					execute: (args, ctx) => this.call(serverName, t.name, args ?? {}, ctx.signal),
				});
			}
		}
		return dynamic;
	}
}
