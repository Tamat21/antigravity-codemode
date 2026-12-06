import crypto from "node:crypto";
import dns from "node:dns/promises";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { detectKind, digestDocument, digestJson, htmlToMarkdown, stripAnsiAndProgress } from "./digest.mjs";

/**
 * Cached HTTP/HTTPS fetcher + smart web distiller for Code Mode (`fetchDigest`).
 *
 * Two-step structural-map caching (1h disk + 64-entry RAM LRU + ETag/304) and
 * SSRF/redirect/binary guardrails are adapted for Node.js 22 from QwinkleTee/fastsh (MIT).
 */

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CHARS = 4_500;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB text cap
const MAX_REDIRECT_HOPS = 5;
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_MEM_ENTRIES = 64;
const USER_AGENT = "antigravity-codemode/1.3.0 (+https://github.com/Tamat21/antigravity-codemode)";

const ALWAYS_BLOCKED_HOSTS = new Set([
	"metadata.google.internal",
	"metadata.goog",
	"169.254.169.254",
	"169.254.170.2",
	"fd00:ec2::254",
]);

const memCache = new Map();

function cacheDir() {
	return path.join(os.tmpdir(), "agy-codemode", "web-cache");
}

function normalizeUrl(rawUrl) {
	const u = new URL(String(rawUrl || "").trim());
	if (u.protocol !== "http:" && u.protocol !== "https:") {
		throw new Error(`Unsupported URL scheme '${u.protocol}' (only http/https allowed)`);
	}
	u.hash = "";
	return u;
}

function urlCacheKey(urlHref) {
	return crypto.createHash("sha256").update(urlHref).digest("hex").slice(0, 24);
}

function isIpv4PrivateOrReserved(ip) {
	const parts = ip.split(".").map((x) => Number.parseInt(x, 10));
	if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return true;
	const [a, b] = parts;
	if (a === 0) return true; // 0.0.0.0/8
	if (a === 10) return true; // 10.0.0.0/8
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
	if (a === 127) return true; // loopback
	if (a === 169 && b === 254) return true; // link-local / cloud metadata
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
	if (a === 192 && b === 168) return true; // 192.168.0.0/16
	if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
	if (a >= 224) return true; // multicast / reserved
	return false;
}

function isMetadataIp(ip) {
	const low = ip.toLowerCase().replace(/^::ffff:/, "");
	return low === "169.254.169.254" || low === "169.254.170.2" || low === "fd00:ec2::254";
}

export function isPrivateOrReservedIp(ip) {
	const clean = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
	if (!clean) return true;
	if (clean.startsWith("::ffff:")) {
		return isIpv4PrivateOrReserved(clean.slice(7));
	}
	const fam = net.isIP(clean);
	if (fam === 4) return isIpv4PrivateOrReserved(clean);
	if (fam === 6) {
		if (clean === "::" || clean === "::1") return true;
		if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // ULA fc00::/7
		if (/^fe[89ab]/i.test(clean)) return true; // link-local fe80::/10
		if (clean.startsWith("ff")) return true; // multicast
		return false;
	}
	return true;
}

async function assertUrlAllowed(urlObj, { blockPrivate = false } = {}) {
	const host = urlObj.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (!host) throw new Error("URL hostname is empty");
	if (ALWAYS_BLOCKED_HOSTS.has(host)) {
		throw new Error(`Blocked cloud metadata host: ${host}`);
	}
	if (blockPrivate && (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal"))) {
		throw new Error(`Blocked private/internal host: ${host}`);
	}

	if (net.isIP(host)) {
		if (isMetadataIp(host)) throw new Error(`Blocked cloud metadata IP: ${host}`);
		if (blockPrivate && isPrivateOrReservedIp(host)) {
			throw new Error(`Blocked private/loopback IP: ${host}`);
		}
		return;
	}

	let records;
	try {
		records = await dns.lookup(host, { all: true, verbatim: true });
	} catch {
		// Let fetch surface DNS error cleanly if unresolvable
		return;
	}
	for (const rec of records) {
		if (isMetadataIp(rec.address)) {
			throw new Error(`Blocked DNS resolution to cloud metadata IP (${rec.address}) for ${host}`);
		}
		if (blockPrivate && isPrivateOrReservedIp(rec.address)) {
			throw new Error(`Blocked DNS resolution to private IP (${rec.address}) for ${host}`);
		}
	}
}

function isBinaryContentType(contentType) {
	const ct = String(contentType || "").toLowerCase();
	if (!ct) return false;
	if (/^(?:image|audio|video|font)\//.test(ct)) return true;
	if (/application\/(?:octet-stream|pdf|zip|gzip|x-tar|x-7z|wasm|vnd\.)/.test(ct)) return true;
	return false;
}

function hasBinaryNul(buf) {
	const probeLen = Math.min(buf.length, 8192);
	for (let i = 0; i < probeLen; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

function touchMemCache(key, entry) {
	if (memCache.has(key)) memCache.delete(key);
	memCache.set(key, entry);
	while (memCache.size > MAX_MEM_ENTRIES) {
		const oldestKey = memCache.keys().next().value;
		memCache.delete(oldestKey);
	}
}

async function readCache(key) {
	if (memCache.has(key)) {
		const hit = memCache.get(key);
		touchMemCache(key, hit);
		return hit;
	}
	try {
		const raw = await fsp.readFile(path.join(cacheDir(), `${key}.json`), "utf8");
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed.content === "string") {
			touchMemCache(key, parsed);
			return parsed;
		}
	} catch {
		// Cache miss
	}
	return null;
}

async function writeCache(key, entry) {
	touchMemCache(key, entry);
	try {
		await fsp.mkdir(cacheDir(), { recursive: true });
		await fsp.writeFile(path.join(cacheDir(), `${key}.json`), JSON.stringify(entry), "utf8");
	} catch {
		// Best effort disk cache
	}
}

function formatBytes(n) {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function readBoundedResponse(res, maxBytes) {
	const contentLength = Number(res.headers.get("content-length") || 0);
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		try {
			await res.body?.cancel();
		} catch {
			// Ignore cancel errors
		}
		throw new Error(`Response too large (${formatBytes(contentLength)} > ${formatBytes(maxBytes)} cap)`);
	}

	if (!res.body) return Buffer.alloc(0);
	const chunks = [];
	let total = 0;
	for await (const chunk of res.body) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > maxBytes) {
			try {
				await res.body.cancel();
			} catch {
				// Ignore
			}
			throw new Error(`Response exceeded ${formatBytes(maxBytes)} streaming cap`);
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks, total);
}

/**
 * Fetch an HTTP(S) URL with 1-hour cache + ETag 304, SSRF protection, HTML->Markdown conversion,
 * and structural distillation / two-step drill-down (`query`, `section`, `find`, `lines`).
 */
export async function execFetchDigest(input, signal) {
	const rawUrl = typeof input === "string" ? input : input?.url;
	if (!rawUrl || typeof rawUrl !== "string") {
		throw new Error("fetchDigest requires a non-empty `url` string.");
	}
	const opts = typeof input === "object" && input !== null ? input : {};
	const initialUrl = normalizeUrl(rawUrl);

	const maxChars = Math.max(200, Math.min(24_000, Number(opts.maxChars) || DEFAULT_MAX_CHARS));
	const timeoutMs = Math.max(500, Math.min(MAX_TIMEOUT_MS, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS));
	const ttlMs = Number.isFinite(Number(opts.ttlMs)) ? Math.max(0, Number(opts.ttlMs)) : DEFAULT_TTL_MS;
	const fresh = Boolean(opts.fresh);
	const blockPrivate = Boolean(opts.blockPrivate);

	const key = urlCacheKey(initialUrl.href);
	const cached = await readCache(key);
	const now = Date.now();

	let entry = null;
	let cacheState = "miss";

	if (cached && !fresh && now - cached.fetchedAt <= ttlMs) {
		entry = cached;
		cacheState = "hit";
	} else {
		await assertUrlAllowed(initialUrl, { blockPrivate });
		const controller = new AbortController();
		const onAbort = () => controller.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		timer.unref();

		try {
			let curUrl = initialUrl;
			let res = null;
			for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
				const reqHeaders = {
					"user-agent": USER_AGENT,
					accept: "text/markdown, text/html, application/json, text/plain;q=0.9, */*;q=0.1",
					...(opts.headers && typeof opts.headers === "object" ? opts.headers : {}),
				};
				if (hop === 0 && cached && !fresh) {
					if (cached.etag) reqHeaders["if-none-match"] = cached.etag;
					if (cached.lastModified) reqHeaders["if-modified-since"] = cached.lastModified;
				}
				res = await fetch(curUrl, {
					method: "GET",
					headers: reqHeaders,
					redirect: "manual",
					signal: controller.signal,
				});
				if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
					if (hop === MAX_REDIRECT_HOPS) {
						throw new Error(`Too many redirects (>${MAX_REDIRECT_HOPS})`);
					}
					const nextUrl = normalizeUrl(new URL(res.headers.get("location"), curUrl).href);
					const crossOrigin = nextUrl.origin !== curUrl.origin;
					// Always block private/loopback targets on cross-origin redirects
					await assertUrlAllowed(nextUrl, { blockPrivate: blockPrivate || crossOrigin });
					curUrl = nextUrl;
					continue;
				}
				break;
			}

			if (res.status === 304 && cached) {
				entry = { ...cached, fetchedAt: now };
				cacheState = "304";
				await writeCache(key, entry);
			} else {
				const contentType = res.headers.get("content-type") || "";
				if (isBinaryContentType(contentType)) {
					try {
						await res.body?.cancel();
					} catch {
						// Ignore
					}
					const arxivMatch = curUrl.href.match(/arxiv\.org\/pdf\/([0-9]+\.[0-9]+(?:v\d+)?)/i);
					const hint = arxivMatch ? ` Tip: try https://arxiv.org/html/${arxivMatch[1]}` : "";
					throw new Error(`Binary content (${contentType}) skipped.${hint}`);
				}

				const buf = await readBoundedResponse(res, MAX_DOWNLOAD_BYTES);
				if (hasBinaryNul(buf)) {
					throw new Error("Binary response detected (NUL bytes in payload).");
				}
				const rawText = buf.toString("utf8");
				const kind = detectKind(rawText, contentType);
				let title = "";
				let content = rawText;

				if (kind === "html") {
					const conv = htmlToMarkdown(rawText, curUrl.href);
					title = conv.title;
					content = conv.markdown;
				} else if (kind !== "json") {
					content = stripAnsiAndProgress(rawText);
				}

				entry = {
					url: curUrl.href,
					status: res.status,
					fetchedAt: now,
					etag: res.headers.get("etag") || "",
					lastModified: res.headers.get("last-modified") || "",
					contentType,
					kind,
					title,
					rawBytes: buf.length,
					content,
				};
				if (res.ok) {
					await writeCache(key, entry);
				}
			}
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	const drill = {
		maxChars: Math.max(200, maxChars - 180),
		query: opts.query,
		section: opts.section,
		find: opts.find,
		lines: opts.lines,
	};

	const distilled =
		entry.kind === "json"
			? digestJson(entry.content, drill)
			: digestDocument(entry.content, drill);

	const totalLines = entry.content ? entry.content.split("\n").length : 0;
	const outBytes = Buffer.byteLength(distilled, "utf8");
	const ratio = outBytes > 0 ? Number((entry.rawBytes / outBytes).toFixed(1)) : 1;
	const header = `[fetchDigest | ${entry.status} | cache:${cacheState} | ${entry.kind} | ${formatBytes(entry.rawBytes)} -> ${formatBytes(outBytes)} (${ratio}x) | L1-L${totalLines}]`;
	const metaLines = [header, `URL: ${entry.url}`];
	if (entry.title) metaLines.push(`Title: ${entry.title}`);
	const formatted = `${metaLines.join("\n")}\n\n${distilled}`;

	if (opts.meta) {
		return {
			text: formatted,
			url: entry.url,
			status: entry.status,
			cached: cacheState !== "miss",
			cacheState,
			kind: entry.kind,
			title: entry.title,
			rawBytes: entry.rawBytes,
			outChars: distilled.length,
			ratio,
			totalLines,
		};
	}
	return formatted;
}

export function clearWebCacheForTest() {
	memCache.clear();
}
