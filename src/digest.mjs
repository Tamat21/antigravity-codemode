/**
 * Smart text, log, JSON, HTML, Markdown, and diff distiller for Code Mode.
 *
 * Compression heuristics (structural line-numbered maps, two-step drill-down,
 * JSON schema distillation, ANSI/progress stripping, and error-preserving log
 * compaction) are adapted for pure cross-platform Node.js from QwinkleTee/fastsh (MIT).
 */

const ANSI_OSC_RX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RX = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OTHER_RX = /\x1b[@-Z\\-_]/g;

const ERROR_LINE_RX =
	/\b(?:error|err!|failed|failure|fatal|panic|panicked|exception|traceback|assertionerror|syntaxerror|typeerror|referenceerror|rangeerror|enoent|eacces|econnrefused|etimedout|segfault|unhandled|exit\s+code\s+[1-9]\d*|status[=:]\s*[45]\d\d|not ok\b|FAIL\b)\b|^\s*E\s{3,}|^npm ERR!|^error\[E\d+\]/i;
const STACK_CONT_RX = /^\s+(?:at\s+|File\s+"|-->\s+|Caused by:|\d+\s*\|\s*|\^+~*)/;

const HTML_ENTITIES = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	copy: "©",
	reg: "®",
	trade: "™",
	laquo: "«",
	raquo: "»",
	bull: "•",
	middot: "·",
};

/**
 * Strip ANSI/OSC escapes, collapse carriage-return progress bars, and normalize newlines.
 */
export function stripAnsiAndProgress(input) {
	if (typeof input !== "string" || input.length === 0) return "";
	let text = input
		.replace(/\r\n/g, "\n")
		.replace(ANSI_OSC_RX, "")
		.replace(ANSI_CSI_RX, "")
		.replace(ANSI_OTHER_RX, "");

	if (text.includes("\r")) {
		text = text
			.split("\n")
			.map((line) => {
				if (!line.includes("\r")) return line;
				const parts = line.split("\r");
				for (let i = parts.length - 1; i >= 0; i--) {
					if (parts[i].length > 0) return parts[i];
				}
				return "";
			})
			.join("\n");
	}
	return text.replace(/\n{3,}/g, "\n\n");
}

/**
 * Safely slice a string without splitting UTF-16 surrogate pairs or leaving unclosed code fences.
 */
export function safeSlice(text, maxChars) {
	if (!text || text.length <= maxChars) return text || "";
	let end = Math.max(0, maxChars);
	if (end > 0 && end < text.length) {
		const code = text.charCodeAt(end - 1);
		if (code >= 0xd800 && code <= 0xdbff) {
			end -= 1;
		}
	}
	let sliced = text.slice(0, end);
	// Balance fenced code blocks if truncated inside one
	const fenceMatches = sliced.match(/^\s*```/gm);
	if (fenceMatches && fenceMatches.length % 2 === 1) {
		if (sliced.length + 4 <= maxChars) {
			sliced += "\n```";
		} else {
			sliced = `${sliced.slice(0, Math.max(0, maxChars - 4))}\n\`\`\``;
		}
	}
	return sliced;
}

export function decodeHtmlEntities(str) {
	return str.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body) => {
		if (body[0] === "#") {
			const codePoint =
				body[1] === "x" || body[1] === "X"
					? Number.parseInt(body.slice(2), 16)
					: Number.parseInt(body.slice(1), 10);
			if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
				try {
					return String.fromCodePoint(codePoint);
				} catch {
					return full;
				}
			}
			return full;
		}
		return HTML_ENTITIES[body.toLowerCase()] ?? full;
	});
}

function resolveSafeHref(href, baseUrl) {
	if (!href) return "";
	const trimmed = href.trim();
	if (!trimmed || /^(?:javascript|data|vbscript):/i.test(trimmed)) return "";
	if (trimmed.startsWith("#")) return trimmed;
	if (!baseUrl) return trimmed;
	try {
		const resolved = new URL(trimmed, baseUrl);
		if (resolved.protocol === "http:" || resolved.protocol === "https:") {
			return resolved.href;
		}
		return "";
	} catch {
		return "";
	}
}

/**
 * Convert HTML into compact, line-addressable Markdown while stripping scripts, styles,
 * navbars, footers, SVGs, and boilerplate chrome.
 */
export function htmlToMarkdown(html, baseUrl = "") {
	if (typeof html !== "string" || !html.trim()) return { title: "", markdown: "" };

	const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	const title = titleMatch
		? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
		: "";

	// Drop head and noisy non-content elements
	let body = html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
		.replace(/<(script|style|noscript|template|svg|iframe|canvas|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
		.replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

	// Prefer <main> or <article> if it holds substantial content (trims sidebar/cookie chrome)
	const fullTextLen = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().length;
	const mainMatch =
		body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) ||
		body.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
	if (mainMatch && fullTextLen > 400) {
		const mainTextLen = mainMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().length;
		if (mainTextLen >= Math.max(250, fullTextLen * 0.3)) {
			body = mainMatch[1];
		}
	}

	// Preserve <pre> code blocks before stripping whitespace
	const codeBlocks = [];
	body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
		const langMatch = inner.match(/<code\b[^>]*class=["'][^"']*(?:language-|lang-)([a-zA-Z0-9_+-]+)/i);
		const lang = langMatch ? langMatch[1] : "";
		const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ""))
			.replace(/\r\n/g, "\n")
			.trim();
		const token = `\n@@CODEBLOCK_${codeBlocks.length}@@\n`;
		codeBlocks.push(`\`\`\`${lang}\n${clean}\n\`\`\``);
		return token;
	});

	// Inline code
	body = body.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => {
		const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
		return clean ? `\`${clean}\`` : "";
	});

	// Headings
	body = body.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
		const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
		if (!clean) return "\n";
		return `\n\n${"#".repeat(Number(level))} ${clean}\n\n`;
	});

	// Links
	body = body.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
		const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
		const url = resolveSafeHref(decodeHtmlEntities(href), baseUrl);
		if (!label) return "";
		if (!url || url === label || url.startsWith("#")) return label;
		return `[${label}](${url})`;
	});

	// Table rows -> compact pipe rows
	body = body.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_, row) => {
		const cells = [];
		row.replace(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi, (__, cell) => {
			const clean = decodeHtmlEntities(cell.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
			cells.push(clean.replace(/\|/g, "\\|"));
			return "";
		});
		return cells.length > 0 ? `\n| ${cells.join(" | ")} |` : "";
	});

	// Lists, blockquotes, horizontal rules, paragraphs, breaks
	body = body
		.replace(/<li\b[^>]*>/gi, "\n- ")
		.replace(/<\/li>/gi, "")
		.replace(/<blockquote\b[^>]*>/gi, "\n> ")
		.replace(/<\/blockquote>/gi, "\n")
		.replace(/<hr\b[^>]*\/?>/gi, "\n---\n")
		.replace(/<br\b[^>]*\/?>/gi, "\n")
		.replace(/<\/(?:p|div|section|header|article|main|tr|table|ul|ol|dl|dt|dd|figure|figcaption)>/gi, "\n\n")
		.replace(/<(?:p|div|section|header|table|ul|ol|dl|dt|dd)\b[^>]*>/gi, "\n");

	// Remove remaining tags & decode entities
	let text = decodeHtmlEntities(body.replace(/<[^>]+>/g, " "));

	// Clean horizontal whitespace per line
	text = text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => l.replace(/[ \t]+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	// Restore fenced code blocks
	text = text.replace(/@@CODEBLOCK_(\d+)@@/g, (_, idx) => codeBlocks[Number(idx)] ?? "");

	if (title && !text.startsWith(`# ${title}`)) {
		const firstLine = text.split("\n", 1)[0] || "";
		if (!firstLine.startsWith("# ")) {
			text = `# ${title}\n\n${text}`;
		}
	}

	return { title, markdown: text.trim() };
}

/**
 * Detect content type heuristically.
 */
export function detectKind(text, hint = "") {
	const h = String(hint || "").toLowerCase();
	if (h.includes("json")) return "json";
	if (h.includes("html") || h.includes("xhtml")) return "html";
	if (h.includes("markdown") || h === "md") return "markdown";
	if (h === "diff" || h === "patch") return "diff";
	if (h === "log") return "log";
	if (h === "text" || h === "plain") return "text";

	const trimmed = text.trimStart();
	if (
		(trimmed.startsWith("{") && text.trimEnd().endsWith("}")) ||
		(trimmed.startsWith("[") && text.trimEnd().endsWith("]"))
	) {
		try {
			JSON.parse(text);
			return "json";
		} catch {
			// Fall through
		}
	}
	if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<article\b|<main\b|<div\b)/i.test(trimmed)) {
		if (/<\/(?:html|body|div|p|section|article|main|head)>/i.test(text)) {
			return "html";
		}
	}
	if (/^(?:diff --git |--- a\/|\+\+\+ b\/|@@ -\d+)/m.test(text.slice(0, 2000))) {
		return "diff";
	}
	const headingCount = (text.match(/^#{1,6}\s+\S/gm) || []).length;
	if (headingCount >= 2) {
		return "markdown";
	}
	const lines = text.split("\n");
	if (lines.length >= 8) {
		const logLike = lines
			.slice(0, 40)
			.filter(
				(l) =>
					/^\s*(?:\[?\d{4}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2}|\[(?:INFO|WARN|ERROR|DEBUG|TRACE|PASS|FAIL|OK)\]|\b(?:INFO|WARN|ERROR|DEBUG|GET|POST|PUT|DELETE|PASS|FAIL)\b)/i.test(
						l,
					) || ERROR_LINE_RX.test(l),
			).length;
		if (logLike >= 3) return "log";
	}
	return "text";
}

function normalizeLogTemplate(line) {
	return line
		.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<TS>")
		.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<TIME>")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>")
		.replace(/\b0x[0-9a-f]+\b/gi, "<HEX>")
		.replace(/\b\d+(?:\.\d+)?(?:ms|s|us|µs|ns|KB|MB|GB|B|%)\b/g, "<QTY>")
		.replace(/\b\d{2,}\b/g, "<N>");
}

/**
 * Compact noisy logs/command output: strip ANSI/progress, collapse duplicate & repeated
 * template lines, and preserve 100% of error/diagnostic lines inside maxChars.
 */
export function compactLog(input, { maxChars = 4500 } = {}) {
	const cleaned = stripAnsiAndProgress(input);
	if (!cleaned) return "";
	const rawLines = cleaned.split("\n");
	if (cleaned.length <= maxChars && rawLines.length <= 20) return cleaned;

	// Pass 1: collapse consecutive exact duplicates
	const deduped = [];
	for (let i = 0; i < rawLines.length; ) {
		const cur = rawLines[i];
		let run = 1;
		while (i + run < rawLines.length && rawLines[i + run] === cur) {
			run++;
		}
		if (run >= 3 && cur.trim() !== "") {
			deduped.push(`${cur} [×${run}]`);
		} else {
			for (let k = 0; k < run; k++) deduped.push(cur);
		}
		i += run;
	}

	// Pass 2: collapse high-frequency repetitive template lines (never collapsing errors)
	const tplCounts = new Map();
	const tplKept = new Map();
	const errorIndices = new Set();
	for (let i = 0; i < deduped.length; i++) {
		if (ERROR_LINE_RX.test(deduped[i])) {
			errorIndices.add(i);
			for (let j = i + 1; j < Math.min(deduped.length, i + 4); j++) {
				if (STACK_CONT_RX.test(deduped[j])) errorIndices.add(j);
				else break;
			}
		}
	}

	for (let i = 0; i < deduped.length; i++) {
		if (errorIndices.has(i) || deduped[i].trim() === "") continue;
		const tpl = normalizeLogTemplate(deduped[i]);
		tplCounts.set(tpl, (tplCounts.get(tpl) || 0) + 1);
	}

	const compacted = [];
	const suppressedTotals = new Map();
	for (let i = 0; i < deduped.length; i++) {
		const line = deduped[i];
		if (errorIndices.has(i) || line.trim() === "") {
			compacted.push(line);
			continue;
		}
		const tpl = normalizeLogTemplate(line);
		const total = tplCounts.get(tpl) || 1;
		if (total >= 6) {
			const seen = (tplKept.get(tpl) || 0) + 1;
			tplKept.set(tpl, seen);
			if (seen <= 2) {
				compacted.push(line);
			} else if (seen === 3) {
				const omitted = total - 3;
				if (omitted > 0) {
					compacted.push(`  ... [×${omitted} similar lines omitted: ${line.slice(0, 80)}]`);
					suppressedTotals.set(tpl, omitted);
				}
			} else if (seen === total) {
				compacted.push(line);
			}
		} else {
			compacted.push(line);
		}
	}

	const joined = compacted.join("\n");
	if (joined.length <= maxChars) return joined;

	// Pass 3: structured head + 100% error diagnostics + summary tail under maxChars
	const headBudget = Math.max(120, Math.floor(maxChars * 0.2));
	const errBudget = Math.max(200, Math.floor(maxChars * 0.48));
	const tailBudget = Math.max(120, Math.floor(maxChars * 0.24));

	const headLines = [];
	let headLen = 0;
	for (const l of compacted) {
		if (headLen + l.length + 1 > headBudget) break;
		headLines.push(l);
		headLen += l.length + 1;
	}

	const tailLines = [];
	let tailLen = 0;
	for (let i = compacted.length - 1; i >= headLines.length; i--) {
		const l = compacted[i];
		if (tailLen + l.length + 1 > tailBudget) break;
		tailLines.unshift(l);
		tailLen += l.length + 1;
	}
	const tailStartIdx = compacted.length - tailLines.length;

	const midErrors = [];
	const seenErr = new Set();
	let errLen = 0;
	let totalMidErrors = 0;
	for (let i = headLines.length; i < tailStartIdx; i++) {
		const l = compacted[i];
		if (ERROR_LINE_RX.test(l) || (i > 0 && ERROR_LINE_RX.test(compacted[i - 1]) && STACK_CONT_RX.test(l))) {
			totalMidErrors++;
			const key = l.trim();
			if (seenErr.has(key)) continue;
			seenErr.add(key);
			if (errLen + l.length + 1 <= errBudget) {
				midErrors.push(`L${i + 1}: ${l}`);
				errLen += l.length + 8;
			}
		}
	}

	const parts = [];
	if (headLines.length > 0) parts.push(headLines.join("\n"));
	if (midErrors.length > 0) {
		parts.push(
			`--- errors/diagnostics (${midErrors.length}/${totalMidErrors} shown) ---\n${midErrors.join("\n")}`,
		);
	} else {
		const omittedLines = Math.max(0, tailStartIdx - headLines.length);
		parts.push(`... [${omittedLines} middle lines omitted] ...`);
	}
	if (tailLines.length > 0) parts.push(`--- tail ---\n${tailLines.join("\n")}`);

	return safeSlice(parts.join("\n"), maxChars);
}

function inferTypeLabel(val) {
	if (val === null) return "null";
	if (Array.isArray(val)) return `array(${val.length})`;
	const t = typeof val;
	if (t === "string") return val.length > 40 ? `string(${val.length})` : "string";
	if (t === "object") return `object(${Object.keys(val).length} keys)`;
	return t;
}

function shrinkJsonValue(val, depth = 0, maxStr = 100) {
	if (val === null || typeof val !== "object") {
		if (typeof val === "string" && val.length > maxStr) {
			return `${val.slice(0, maxStr)}…(${val.length}ch)`;
		}
		return val;
	}
	if (depth >= 2) return `<${inferTypeLabel(val)}>`;
	if (Array.isArray(val)) {
		if (val.length === 0) return [];
		if (val.length <= 3) return val.map((x) => shrinkJsonValue(x, depth + 1, maxStr));
		return [
			shrinkJsonValue(val[0], depth + 1, maxStr),
			shrinkJsonValue(val[1], depth + 1, maxStr),
			`…(+${val.length - 3} more)…`,
			shrinkJsonValue(val[val.length - 1], depth + 1, maxStr),
		];
	}
	const keys = Object.keys(val);
	const out = {};
	const limit = depth === 0 ? 16 : 8;
	for (const k of keys.slice(0, limit)) {
		out[k] = shrinkJsonValue(val[k], depth + 1, maxStr);
	}
	if (keys.length > limit) {
		out[`…+${keys.length - limit} keys`] = keys.slice(limit, limit + 8).join(", ");
	}
	return out;
}

/**
 * Distill large JSON into compact schema + counts + sample items (great for GitHub/REST APIs).
 */
export function digestJson(raw, { maxChars = 4500, query, find, lines } = {}) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return compactLog(raw, { maxChars });
	}

	// If explicit drill-down requested on JSON, pretty-print and run document drill-down
	if (query || find || lines) {
		const pretty = JSON.stringify(parsed, null, 2);
		return digestDocument(pretty, { maxChars, query, find, lines });
	}

	const compactStr = JSON.stringify(parsed);
	if (compactStr.length <= maxChars) return compactStr;

	const out = [];
	if (Array.isArray(parsed)) {
		out.push(`JSON Array: ${parsed.length} items (${raw.length} chars)`);
		const firstObj = parsed.find((x) => x && typeof x === "object" && !Array.isArray(x));
		if (firstObj) {
			const keys = Object.keys(firstObj);
			const schema = keys
				.slice(0, 20)
				.map((k) => `${k}:${inferTypeLabel(firstObj[k])}`)
				.join(", ");
			out.push(`Item schema (${keys.length} keys): { ${schema}${keys.length > 20 ? ", …" : ""} }`);
		}
		// Compact indexed entries if objects have recognizable title/name/id fields
		const labelKeys = ["full_name", "name", "title", "tag_name", "path", "id", "sha", "login", "message", "url"];
		if (firstObj && labelKeys.some((k) => k in firstObj)) {
			const maxList = Math.min(parsed.length, 25);
			const rows = [];
			for (let i = 0; i < maxList; i++) {
				const it = parsed[i];
				if (!it || typeof it !== "object") {
					rows.push(`[${i}] ${JSON.stringify(it).slice(0, 80)}`);
					continue;
				}
				const picked = [];
				for (const k of labelKeys) {
					if (it[k] !== undefined && it[k] !== null && it[k] !== "") {
						const v = String(it[k]).replace(/\s+/g, " ").slice(0, 70);
						picked.push(`${k}=${v}`);
						if (picked.length >= 3) break;
					}
				}
				rows.push(`[${i}] ${picked.join(" | ") || JSON.stringify(shrinkJsonValue(it, 1, 50))}`);
			}
			out.push(`Entries (showing ${maxList}/${parsed.length}):\n${rows.join("\n")}`);
		}
		const samples =
			parsed.length <= 3
				? parsed.map((x) => shrinkJsonValue(x, 0, 90))
				: [
						shrinkJsonValue(parsed[0], 0, 90),
						shrinkJsonValue(parsed[1], 0, 90),
						shrinkJsonValue(parsed[parsed.length - 1], 0, 90),
					];
		out.push(`Samples (first 2 + last):\n${JSON.stringify(samples, null, 2)}`);
	} else if (parsed && typeof parsed === "object") {
		const keys = Object.keys(parsed);
		out.push(`JSON Object: ${keys.length} top-level keys (${raw.length} chars)`);
		const schemaLines = keys.slice(0, 30).map((k) => {
			const v = parsed[k];
			if (Array.isArray(v)) {
				const sub = v[0] && typeof v[0] === "object" && !Array.isArray(v[0])
					? ` [{${Object.keys(v[0]).slice(0, 6).join(",")}}]`
					: "";
				return `  ${k}: array(${v.length})${sub}`;
			}
			if (v && typeof v === "object") {
				return `  ${k}: object(${Object.keys(v).length} keys: ${Object.keys(v).slice(0, 6).join(",")})`;
			}
			const preview = typeof v === "string" ? JSON.stringify(v.slice(0, 80)) : String(v);
			return `  ${k}: ${preview}`;
		});
		out.push(schemaLines.join("\n"));
		if (keys.length > 30) out.push(`  … +${keys.length - 30} more keys`);

		// Highlight largest array field if present (common REST envelope like { items: [...] })
		const bigArrKey = keys.find((k) => Array.isArray(parsed[k]) && parsed[k].length > 0);
		if (bigArrKey) {
			const arr = parsed[bigArrKey];
			const samples = arr.slice(0, 2).map((x) => shrinkJsonValue(x, 0, 80));
			out.push(`Sample ${bigArrKey}[0..${samples.length - 1}] (of ${arr.length}):\n${JSON.stringify(samples, null, 2)}`);
		}
	} else {
		return safeSlice(String(parsed), maxChars);
	}

	return safeSlice(out.join("\n"), maxChars);
}

/**
 * Distill unified diffs by file summary (+added/-deleted) + hunks within maxChars.
 */
export function digestDiff(raw, { maxChars = 4500 } = {}) {
	const cleaned = stripAnsiAndProgress(raw);
	if (cleaned.length <= maxChars) return cleaned;
	const lines = cleaned.split("\n");
	const files = [];
	let cur = null;
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		const dm = l.match(/^diff --git a\/(.+?) b\/(.+)$/) || l.match(/^\+\+\+ b\/(.+)$/);
		if (dm && (l.startsWith("diff --git") || !cur)) {
			cur = { name: dm[2] || dm[1], added: 0, deleted: 0, startLine: i + 1 };
			files.push(cur);
		} else if (cur) {
			if (l.startsWith("+") && !l.startsWith("+++")) cur.added++;
			else if (l.startsWith("-") && !l.startsWith("---")) cur.deleted++;
		}
	}
	const summary = [
		`Diff summary (${files.length} files, ${lines.length} lines):`,
		...files.slice(0, 40).map((f) => `  L${f.startLine}: ${f.name} (+${f.added}/-${f.deleted})`),
	];
	if (files.length > 40) summary.push(`  … +${files.length - 40} more files`);
	const header = summary.join("\n");
	const remaining = maxChars - header.length - 20;
	if (remaining <= 200) return safeSlice(header, maxChars);
	return `${header}\n\n${safeSlice(cleaned, remaining)}`;
}

function parseLineRange(spec, totalLines) {
	if (!spec) return null;
	let start = 1;
	let end = totalLines;
	if (Array.isArray(spec)) {
		start = Number(spec[0]) || 1;
		end = Number(spec[1]) || totalLines;
	} else if (typeof spec === "object") {
		start = Number(spec.start ?? spec.startLine ?? 1) || 1;
		end = Number(spec.end ?? spec.endLine ?? totalLines) || totalLines;
	} else {
		const m = String(spec)
			.trim()
			.match(/^L?(\d+)(?:\s*[-:,]\s*L?(\d+))?$/i);
		if (!m) return null;
		start = Number(m[1]);
		end = m[2] ? Number(m[2]) : Math.min(totalLines, start + 80);
	}
	start = Math.max(1, Math.min(totalLines, start));
	end = Math.max(start, Math.min(totalLines, end));
	return [start, end];
}

function extractHeadings(lines) {
	const headings = [];
	let inFence = false;
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		if (/^\s*```/.test(l)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const m = l.match(/^(#{1,6})\s+(.+)$/);
		if (m) {
			headings.push({ line: i + 1, level: m[1].length, text: m[2].trim() });
		}
	}
	return headings;
}

/**
 * Distill Markdown / plain document into either:
 * - exact line slice (`lines`)
 * - matched heading section (`section`)
 * - regex/literal line search (`find`)
 * - keyword-scored top passages (`query`)
 * - or a line-numbered structural map (`L1..LN`) under `maxChars`.
 */
export function digestDocument(text, { maxChars = 4500, query, section, find, lines: lineSpec } = {}) {
	const cleaned = stripAnsiAndProgress(text);
	const allLines = cleaned.split("\n");
	const totalLines = allLines.length;

	// 1. Exact line range drill-down
	if (lineSpec) {
		const range = parseLineRange(lineSpec, totalLines);
		if (range) {
			const [s, e] = range;
			const numbered = allLines.slice(s - 1, e).map((l, idx) => `L${s + idx}: ${l}`);
			return safeSlice(`Lines L${s}-L${e} of ${totalLines}:\n${numbered.join("\n")}`, maxChars);
		}
	}

	// 2. Section drill-down by heading
	if (section) {
		const needle = String(section).trim().toLowerCase();
		const headings = extractHeadings(allLines);
		const idx = headings.findIndex((h) => h.text.toLowerCase().includes(needle));
		if (idx !== -1) {
			const startH = headings[idx];
			let endLine = totalLines;
			for (let k = idx + 1; k < headings.length; k++) {
				if (headings[k].level <= startH.level) {
					endLine = headings[k].line - 1;
					break;
				}
			}
			const slice = allLines
				.slice(startH.line - 1, endLine)
				.map((l, off) => `L${startH.line + off}: ${l}`);
			return safeSlice(
				`Section "${startH.text}" (L${startH.line}-L${endLine} of ${totalLines}):\n${slice.join("\n")}`,
				maxChars,
			);
		}
		const avail = headings
			.slice(0, 25)
			.map((h) => `L${h.line}: ${"#".repeat(h.level)} ${h.text}`)
			.join("\n");
		return safeSlice(
			`Section "${section}" not found. Available headings (${headings.length}):\n${avail || "(none)"}`,
			maxChars,
		);
	}

	// 3. Literal / regex find drill-down with +-2 context lines
	if (find) {
		const pattern = String(find);
		let rx;
		try {
			rx = new RegExp(pattern, "i");
		} catch {
			rx = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
		}
		const hitIndices = [];
		for (let i = 0; i < totalLines; i++) {
			if (rx.test(allLines[i])) hitIndices.push(i);
		}
		if (hitIndices.length === 0) {
			return `No matches for "${pattern}" across ${totalLines} lines.`;
		}
		// Merge +-2 context windows
		const ranges = [];
		for (const idx of hitIndices) {
			const s = Math.max(0, idx - 2);
			const e = Math.min(totalLines - 1, idx + 2);
			if (ranges.length > 0 && s <= ranges[ranges.length - 1][1] + 1) {
				ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
			} else {
				ranges.push([s, e]);
			}
		}
		const out = [`Matches for "${pattern}": ${hitIndices.length} line(s) across ${ranges.length} block(s)`];
		let len = out[0].length;
		for (const [s, e] of ranges) {
			const block = [`-- L${s + 1}-L${e + 1} --`];
			for (let k = s; k <= e; k++) {
				const mark = rx.test(allLines[k]) ? ">" : " ";
				block.push(`${mark}L${k + 1}: ${allLines[k]}`);
			}
			const str = block.join("\n");
			if (len + str.length + 2 > maxChars && out.length > 1) {
				out.push(`... [additional matches omitted under ${maxChars}-char budget]`);
				break;
			}
			out.push(str);
			len += str.length + 2;
		}
		return safeSlice(out.join("\n"), maxChars);
	}

	// 4. Semantic-ish BM25 / token-overlap passage query
	if (query) {
		const terms = Array.from(
			new Set(
				String(query)
					.toLowerCase()
					.split(/[^a-z0-9_\u0400-\u04ff]+/i)
					.filter((t) => t.length >= 2),
			),
		);
		if (terms.length === 0) return digestDocument(cleaned, { maxChars });

		// Group into ~8-line overlapping/paragraph blocks
		const chunks = [];
		let curStart = 0;
		let curLines = [];
		for (let i = 0; i < totalLines; i++) {
			curLines.push(allLines[i]);
			const isBreak = allLines[i].trim() === "" && curLines.length >= 4;
			if (isBreak || curLines.length >= 12 || i === totalLines - 1) {
				const txt = curLines.join("\n").trim();
				if (txt) {
					chunks.push({ start: curStart + 1, end: i + 1, text: txt, lower: txt.toLowerCase() });
				}
				curStart = i + 1;
				curLines = [];
			}
		}

		// Score chunks by unique term coverage + IDF-weighted frequency + heading boost
		const df = new Map();
		for (const t of terms) {
			let c = 0;
			for (const ch of chunks) if (ch.lower.includes(t)) c++;
			df.set(t, c);
		}
		const N = Math.max(1, chunks.length);
		const scored = chunks
			.map((ch) => {
				let score = 0;
				let matchedTerms = 0;
				for (const t of terms) {
					if (!ch.lower.includes(t)) continue;
					matchedTerms++;
					const idf = Math.log(1 + (N + 0.5) / ((df.get(t) || 0) + 0.5));
					let hits = 0;
					let pos = 0;
					while ((pos = ch.lower.indexOf(t, pos)) !== -1 && hits < 5) {
						hits++;
						pos += t.length;
					}
					score += idf * (1 + Math.log1p(hits));
				}
				if (matchedTerms === 0) return { ...ch, score: 0 };
				if (/^#{1,6}\s/m.test(ch.text)) score *= 1.25;
				score *= 1 + (matchedTerms / terms.length);
				return { ...ch, score };
			})
			.filter((ch) => ch.score > 0)
			.sort((a, b) => b.score - a.score);

		if (scored.length === 0) {
			return `No relevant passages for query "${query}" across ${totalLines} lines.`;
		}

		const picked = [];
		let used = 80;
		for (const ch of scored) {
			const formatted = `--- L${ch.start}-L${ch.end} ---\n${ch.text}`;
			if (used + formatted.length + 2 > maxChars && picked.length > 0) break;
			picked.push({ start: ch.start, formatted });
			used += formatted.length + 2;
		}
		picked.sort((a, b) => a.start - b.start);
		return safeSlice(
			`Query "${query}" (${picked.length}/${scored.length} matched chunks, ${totalLines} total lines):\n\n${picked.map((p) => p.formatted).join("\n\n")}`,
			maxChars,
		);
	}

	// 5. Already fits within budget
	if (cleaned.length <= maxChars) return cleaned;

	// 6. Default: Compact line-numbered structural map (L1..LN) + intro + key outlines
	const headings = extractHeadings(allLines);
	const out = [];

	// Intro excerpt (~18% budget)
	const introBudget = Math.max(180, Math.floor(maxChars * 0.18));
	const introLines = [];
	let introLen = 0;
	for (let i = 0; i < Math.min(totalLines, 25); i++) {
		const l = allLines[i];
		if (introLen + l.length + 6 > introBudget) break;
		introLines.push(`L${i + 1}: ${l}`);
		introLen += l.length + 6;
	}
	if (introLines.length > 0) {
		out.push(`## Overview (L1-L${introLines.length} of L${totalLines})\n${introLines.join("\n")}`);
	}

	// Heading map (~65% budget); omit inline previews automatically when TOC is large so all sections fit
	if (headings.length > 0) {
		const mapBudget = Math.max(400, Math.floor(maxChars * 0.65));
		const includePreviews = headings.length <= 10 && headings.length * 105 <= mapBudget;
		const mapLines = [];
		let mapLen = 0;
		for (let i = 0; i < headings.length; i++) {
			const h = headings[i];
			const nextLine = headings[i + 1] ? headings[i + 1].line - 1 : totalLines;
			const span = nextLine - h.line + 1;
			let preview = "";
			if (includePreviews) {
				for (let k = h.line; k < Math.min(nextLine, h.line + 4); k++) {
					const candidate = allLines[k]?.trim() || "";
					if (candidate && !candidate.startsWith("#") && !candidate.startsWith("```")) {
						preview = ` — ${candidate.slice(0, 70)}`;
						break;
					}
				}
			}
			const indent = h.level > 2 ? "  ".repeat(Math.min(3, h.level - 2)) : "";
			const entry = `L${h.line} (${span}L): ${indent}${"#".repeat(h.level)} ${h.text}${preview}`;
			if (mapLen + entry.length + 1 > mapBudget) {
				mapLines.push(`... (+${headings.length - i} more headings)`);
				break;
			}
			mapLines.push(entry);
			mapLen += entry.length + 1;
		}
		out.push(`## Structural Map (${headings.length} sections, L1-L${totalLines})\n${mapLines.join("\n")}`);
	} else {
		// No headings: keep head + tail excerpt
		const tailBudget = Math.max(200, Math.floor(maxChars * 0.35));
		const tail = [];
		let tLen = 0;
		for (let i = totalLines - 1; i >= introLines.length; i--) {
			const entry = `L${i + 1}: ${allLines[i]}`;
			if (tLen + entry.length + 1 > tailBudget) break;
			tail.unshift(entry);
			tLen += entry.length + 1;
		}
		if (tail.length > 0) {
			out.push(`## Tail (L${totalLines - tail.length + 1}-L${totalLines})\n${tail.join("\n")}`);
		}
	}

	out.push(`Drill down: pass { section: "...", query: "...", find: "...", or lines: "A-B" }`);
	return safeSlice(out.join("\n\n"), maxChars);
}

/**
 * Unified smart distiller for arbitrary text, JSON, HTML, Markdown, diffs, or logs.
 */
export function smartDigest(input, opts = {}) {
	const raw = typeof input === "string" ? input : JSON.stringify(input ?? "");
	const maxChars = Math.max(200, Math.min(24_000, Number(opts.maxChars) || 4500));
	const kind = detectKind(raw, opts.kind || opts.contentType || "");
	const drill = {
		maxChars,
		query: opts.query,
		section: opts.section,
		find: opts.find,
		lines: opts.lines,
	};

	let text;
	let title = opts.title || "";
	let canonicalLines = 0;

	if (kind === "html") {
		const conv = htmlToMarkdown(raw, opts.baseUrl || "");
		title = title || conv.title;
		canonicalLines = conv.markdown ? conv.markdown.split("\n").length : 0;
		text = digestDocument(conv.markdown, drill);
	} else if (kind === "json") {
		canonicalLines = raw.split("\n").length;
		text = digestJson(raw, drill);
	} else if (kind === "diff" && !opts.query && !opts.find && !opts.lines) {
		canonicalLines = raw.split("\n").length;
		text = digestDiff(raw, { maxChars });
	} else if (kind === "markdown" || opts.query || opts.section || opts.find || opts.lines) {
		const cleaned = stripAnsiAndProgress(raw);
		canonicalLines = cleaned.split("\n").length;
		text = digestDocument(cleaned, drill);
	} else {
		const cleaned = stripAnsiAndProgress(raw);
		canonicalLines = cleaned.split("\n").length;
		text = compactLog(cleaned, { maxChars });
	}

	const rawChars = raw.length;
	const outChars = text.length;
	const ratio = outChars > 0 ? Number((rawChars / outChars).toFixed(1)) : 1;

	return {
		text,
		title,
		kind,
		rawChars,
		outChars,
		compressed: outChars < rawChars,
		ratio,
		totalLines: canonicalLines,
	};
}

/**
 * Smart overflow handler for Code Mode execute() responses.
 * Uses structural distillation for compressible multi-line/JSON/HTML/log payloads while
 * preserving the standard `truncated N chars; full output saved to <path>` contract.
 */
export function formatSmartOverflow(fullText, maxChars, savedPath = "") {
	if (fullText.length <= maxChars) return fullText;

	const kind = detectKind(fullText);
	const lineCount = fullText.split("\n").length;
	const isCompressible = kind === "json" || kind === "html" || kind === "markdown" || kind === "diff" || lineCount >= 6;

	if (isCompressible) {
		const reserve = savedPath ? Math.min(220, savedPath.length + 120) : 90;
		const digestBudget = Math.max(120, maxChars - reserve);
		const res = smartDigest(fullText, { maxChars: digestBudget, kind });
		const omitted = Math.max(0, fullText.length - res.text.length);
		const ratioNote = res.ratio > 1.1 ? `${res.kind}, ${res.ratio}x` : res.kind;
		const note = savedPath
			? `\n... [smart-distilled (${ratioNote}); truncated ${omitted} chars; full output saved to ${savedPath}] ...`
			: `\n... [smart-distilled (${ratioNote}); truncated ${omitted} chars] ...`;
		return `${res.text}${note}`;
	}

	// Single-line / incompressible blob: head + note + tail (preserves START/END markers)
	const headBudget = Math.max(80, Math.floor(maxChars * 0.55));
	const tailBudget = Math.max(60, Math.floor(maxChars * 0.3));
	const omitted = Math.max(0, fullText.length - headBudget - tailBudget);
	const note = savedPath
		? `\n... [truncated ${omitted} chars; full output saved to ${savedPath}] ...\n`
		: `\n... [truncated ${omitted} chars] ...\n`;
	return `${fullText.slice(0, headBudget)}${note}${fullText.slice(fullText.length - tailBudget)}`;
}
