import { renderToolSignature, toCodemodeIdentifier } from "@earendil-works/pi-codemode";

const K1 = 1.2;
const B = 0.75;

function tokenize(text) {
	if (typeof text !== "string" || !text) return [];
	const expanded = text
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[^A-Za-z0-9]+/g, " ")
		.toLowerCase();
	return expanded.split(/\s+/).filter(Boolean);
}

function collectParamTokens(schema) {
	if (!schema || typeof schema !== "object") return [];
	const tokens = [];
	const props = schema.properties;
	if (props && typeof props === "object") {
		for (const [key, val] of Object.entries(props)) {
			tokens.push(...tokenize(key));
			if (val && typeof val === "object" && typeof val.description === "string") {
				tokens.push(...tokenize(val.description));
			}
		}
	}
	return tokens;
}

const GATEWAY_HELPERS = [
	{
		name: "mcp.listServers",
		namespace: "mcp",
		description: "List all configured and cached MCP servers with connection state and tool counts.",
		signature: "(): Promise<Array<{ name: string; source: string; transport: string; configured: boolean; connected: boolean; cachedToolCount: number; liveToolCount: number }>>",
	},
	{
		name: "mcp.connect",
		namespace: "mcp",
		description: "Connect to a configured MCP server lazily and refresh its live tool schemas.",
		signature: "(serverName: string): Promise<{ server: string; connected: boolean; toolCount: number; tools: string[] }>",
	},
	{
		name: "mcp.disconnect",
		namespace: "mcp",
		description: "Disconnect a live MCP server connection and close its child process/transport.",
		signature: "(serverName: string): Promise<{ server: string; disconnected: boolean }>",
	},
	{
		name: "mcp.call",
		namespace: "mcp",
		description: "Call a tool on any configured MCP server (auto-connecting lazily if needed).",
		signature: "(serverName: string, toolName: string, args?: Record<string, unknown>): Promise<unknown>",
	},
	{
		name: "mcp.listResources",
		namespace: "mcp",
		description: "List MCP resources exposed by a configured server.",
		signature: "(serverName: string): Promise<Array<{ uri: string; name?: string; description?: string; mimeType?: string }>>",
	},
	{
		name: "mcp.readResource",
		namespace: "mcp",
		description: "Read an MCP resource URI from a configured server.",
		signature: "(serverName: string, uri: string): Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }>",
	},
	{
		name: "searchTools",
		namespace: "codemode",
		description: "BM25 search over local tools and cached/connected MCP tools.",
		signature: "(query: string, opts?: { limit?: number; namespace?: string }): Promise<Array<{ name: string; jsName: string; namespace: string; description: string; connected: boolean }>>",
	},
	{
		name: "describeTool",
		namespace: "codemode",
		description: "Get full TypeScript signature, description, and schema details for a tool.",
		signature: "(name: string): Promise<{ name: string; jsName: string; namespace: string; description: string; signature: string; callExample: string; inputSchema?: unknown; connected: boolean } | undefined>",
	},
	{
		name: "describeNamespace",
		namespace: "codemode",
		description: "List all tools in a namespace or MCP server.",
		signature: "(name: string): Promise<{ name: string; kind: 'builtin' | 'mcp'; connected?: boolean; toolCount: number; tools: Array<{ name: string; jsName: string; description: string }> } | undefined>",
	},
];

/**
 * BM25 index and TypeScript declaration formatter over local Code Mode tools and
 * cached/live Antigravity MCP server schemas.
 */
export class ToolSearchEngine {
	constructor({ localSpecs = [], mcpBridge }) {
		this.localSpecs = localSpecs;
		this.mcpBridge = mcpBridge;
	}

	#buildCatalog() {
		const entries = [];

		for (const spec of this.localSpecs) {
			entries.push({
				name: spec.name,
				jsName: toCodemodeIdentifier(spec.name),
				callName: spec.name,
				namespace: spec.namespace || "local",
				kind: "builtin",
				description: spec.description || "",
				signature: spec.signature,
				inputSchema: spec.inputSchema,
				outputSchema: spec.outputSchema,
				connected: true,
				configured: true,
				callExample: `${spec.name}(...)`,
			});
		}

		for (const helper of GATEWAY_HELPERS) {
			entries.push({
				name: helper.name,
				jsName: helper.name,
				callName: helper.name,
				namespace: helper.namespace,
				kind: "builtin",
				description: helper.description,
				signature: helper.signature,
				connected: true,
				configured: true,
				callExample: `${helper.name}(...)`,
			});
		}

		for (const item of this.mcpBridge.getAllIndexedTools()) {
			const jsName = toCodemodeIdentifier(item.fullName);
			entries.push({
				name: item.fullName,
				shortName: item.name,
				jsName,
				callName: jsName,
				namespace: item.server,
				kind: "mcp",
				description: item.description,
				inputSchema: item.inputSchema,
				connected: item.connected,
				configured: item.configured,
				callExample: `mcp.call(${JSON.stringify(item.server)}, ${JSON.stringify(item.name)}, { ... })`,
			});
		}

		return entries;
	}

	#renderSignature(entry) {
		if (entry.signature) {
			return `${entry.name}${entry.signature};`;
		}
		try {
			return renderToolSignature(
				{
					name: entry.callName,
					inputSchema: entry.inputSchema,
					outputSchema: entry.outputSchema,
				},
				{ inputMaxChars: 1200 },
			);
		} catch {
			return `${entry.callName}(args?: Record<string, unknown>): Promise<unknown>;`;
		}
	}

	searchTools(query = "", { limit = 10, namespace } = {}) {
		let catalog = this.#buildCatalog();
		if (namespace && typeof namespace === "string") {
			const nsLower = namespace.toLowerCase();
			catalog = catalog.filter((e) => e.namespace.toLowerCase() === nsLower);
		}

		const cap = Math.max(1, Math.min(Number(limit) || 10, 100));
		const qTokens = tokenize(query);
		if (qTokens.length === 0) {
			return catalog.slice(0, cap).map((e) => ({
				name: e.name,
				jsName: e.jsName,
				namespace: e.namespace,
				description: e.description,
				connected: e.connected,
			}));
		}

		const docs = catalog.map((entry) => {
			const tokens = [
				...tokenize(entry.name),
				...tokenize(entry.name),
				...tokenize(entry.name),
				...tokenize(entry.shortName || ""),
				...tokenize(entry.namespace),
				...tokenize(entry.namespace),
				...tokenize(entry.description),
				...collectParamTokens(entry.inputSchema),
			];
			const tf = new Map();
			for (const tok of tokens) {
				tf.set(tok, (tf.get(tok) || 0) + 1);
			}
			return { entry, tf, len: tokens.length || 1 };
		});

		const avgDl = docs.reduce((sum, d) => sum + d.len, 0) / Math.max(1, docs.length);
		const df = new Map();
		for (const q of new Set(qTokens)) {
			let count = 0;
			for (const doc of docs) {
				if (doc.tf.has(q)) count += 1;
			}
			df.set(q, count);
		}

		const queryLower = query.toLowerCase().trim();
		const scored = [];
		for (const doc of docs) {
			let score = 0;
			for (const q of qTokens) {
				const freq = doc.tf.get(q) || 0;
				if (freq === 0) continue;
				const docFreq = df.get(q) || 0;
				const idf = Math.log(1 + (docs.length - docFreq + 0.5) / (docFreq + 0.5));
				const num = freq * (K1 + 1);
				const den = freq + K1 * (1 - B + (B * doc.len) / avgDl);
				score += idf * (num / den);
			}
			if (doc.entry.name.toLowerCase().includes(queryLower)) score += 3;
			if (doc.entry.namespace.toLowerCase() === queryLower) score += 2;
			if (score > 0) scored.push({ entry: doc.entry, score });
		}

		scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
		return scored.slice(0, cap).map(({ entry }) => ({
			name: entry.name,
			jsName: entry.jsName,
			namespace: entry.namespace,
			description: entry.description,
			connected: entry.connected,
		}));
	}

	describeTool(name) {
		if (typeof name !== "string" || !name.trim()) return undefined;
		const needle = name.trim();
		const catalog = this.#buildCatalog();
		const entry = catalog.find(
			(e) =>
				e.name === needle ||
				e.jsName === needle ||
				e.shortName === needle ||
				`${e.namespace}.${e.shortName}` === needle ||
				`${e.namespace}/${e.shortName}` === needle,
		);
		if (!entry) return undefined;
		return {
			name: entry.name,
			jsName: entry.jsName,
			namespace: entry.namespace,
			description: entry.description,
			signature: this.#renderSignature(entry),
			callExample: entry.callExample,
			inputSchema: entry.inputSchema,
			connected: entry.connected,
		};
	}

	describeNamespace(name) {
		if (typeof name !== "string" || !name.trim()) return undefined;
		const needle = name.trim();
		const catalog = this.#buildCatalog();
		const matching = catalog.filter((e) => e.namespace === needle);
		if (matching.length === 0) return undefined;
		const serverInfo = this.mcpBridge.listServers().find((s) => s.name === needle);
		return {
			name: needle,
			kind: serverInfo ? "mcp" : "builtin",
			...(serverInfo ? { connected: serverInfo.connected, configured: serverInfo.configured } : {}),
			toolCount: matching.length,
			tools: matching.map((e) => ({
				name: e.name,
				jsName: e.jsName,
				description: e.description,
			})),
		};
	}

	formatSearchReport({ query = "", namespace, detail = "signatures", limit = 10, maxChars = 8500, maxBytes = 9400 } = {}) {
		const matches = this.searchTools(query, { limit, namespace });
		const servers = this.mcpBridge.listServers();

		if (matches.length === 0) {
			const availableNs = [...new Set(["fs", "shell", "mcp", "codemode", ...servers.map((s) => s.name)])];
			return `No tools matched query=${JSON.stringify(query)}${namespace ? ` namespace=${namespace}` : ""}.\nAvailable namespaces: ${availableNs.join(", ")}`;
		}

		const budget = Math.max(800, Number(maxChars) || 8500);
		const byteCap = Math.max(900, Number(maxBytes) || 9400);
		const footerReserve = 160;
		const bodyByteLimit = Math.max(400, byteCap - footerReserve);
		const trimDesc = (s, cap = 200) => {
			if (!s || s.length <= cap) return s || "";
			return `${s.slice(0, cap - 1).trimEnd()}…`;
		};

		const lines = [
			`Matched ${matches.length} tool(s)${query ? ` for ${JSON.stringify(query)}` : ""}${namespace ? ` in namespace '${namespace}'` : ""}:`,
			"",
		];
		let usedChars = lines.join("\n").length;
		let usedBytes = Buffer.byteLength(lines.join("\n"), "utf8");
		let foldedCount = 0;
		let omittedCount = 0;

		const appendSummaryLine = (summaryLine, respectCharBudget) => {
			const addChars = summaryLine.length + 1;
			const addBytes = Buffer.byteLength(summaryLine, "utf8") + 1;
			if (usedBytes + addBytes > bodyByteLimit || (respectCharBudget && usedChars + addChars > budget && usedChars > 400)) {
				omittedCount += 1;
				return false;
			}
			lines.push(summaryLine);
			usedChars += addChars;
			usedBytes += addBytes;
			return true;
		};

		for (const item of matches) {
			const info = this.describeTool(item.name);
			const summaryLine = `- ${item.name} [${item.namespace}${item.connected ? "" : ", lazy"}] — ${trimDesc(item.description, 160)}`;
			if (detail === "summary") {
				appendSummaryLine(summaryLine, true);
				continue;
			}

			const block = [`### ${item.name} (${item.namespace}${item.connected ? ", ready" : ", lazy-connect"})`];
			if (item.description) block.push(trimDesc(item.description, 240));
			if (info?.signature) {
				block.push("```ts");
				block.push(info.signature);
				block.push("```");
			}
			if (info?.callExample && info.namespace !== "fs" && info.namespace !== "shell") {
				block.push(`Call via: \`${info.callExample}\``);
			}
			if (detail === "full" && info?.inputSchema) {
				const rawSchema = JSON.stringify(info.inputSchema);
				const maxSchemaChars = Math.min(2200, Math.max(300, bodyByteLimit - usedBytes - 200));
				block.push(
					rawSchema.length > maxSchemaChars
						? `Schema: ${rawSchema.slice(0, maxSchemaChars - 1)}…`
						: `Schema: ${rawSchema}`,
				);
			}
			block.push("");

			const blockText = block.join("\n");
			const blockBytes = Buffer.byteLength(blockText, "utf8") + 1;
			const overCharBudget = usedChars + blockText.length > budget && usedChars > 400;
			const overByteBudget = usedBytes + blockBytes > bodyByteLimit;
			if (overCharBudget || overByteBudget) {
				if (appendSummaryLine(summaryLine, false)) {
					foldedCount += 1;
				}
				continue;
			}
			lines.push(...block);
			usedChars += blockText.length + 1;
			usedBytes += blockBytes;
		}

		if (foldedCount > 0 || omittedCount > 0) {
			lines.push("");
			const notes = [];
			if (foldedCount > 0) {
				notes.push(`${foldedCount} additional match(es) folded to summary under ${budget}-char budget`);
			}
			if (omittedCount > 0) {
				notes.push(`${omittedCount} match(es) omitted under ${byteCap}-byte host-safe cap`);
			}
			lines.push(`[${notes.join("; ")}; call describeTool(name) or narrow query/limit for full signatures]`);
		}

		return lines.join("\n").trim();
	}
}
