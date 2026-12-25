import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compactLog, smartDigest } from "./digest.mjs";
import { execFetchDigest, gcDirectoryFiles } from "./web.mjs";

const DEFAULT_READ_MAX_BYTES = 512 * 1024;
const MAX_SHELL_OUTPUT_BYTES = 1024 * 1024;
const MAX_STREAM_CAPTURE_BYTES = 16 * 1024 * 1024;
const HALF_SHELL_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
const DEFAULT_GLOB_LIMIT = 500;
const DEFAULT_GREP_LIMIT = 200;

const CATASTROPHIC_RX =
	/(?:Remove-Item|ri|rm|del|rd|rmdir)\s+[^\n;|]*(?:-Recurse|-r|\/s)[^\n;|]*\s+["']?(?:[A-Za-z]:\\(?:Windows|Users(?:\\[^\\/\s"';|]+)?)?|\/(?:home(?:\/[^/\s"';|]+)?)?|~\/?)["']?\s*(?:$|[;|])/i;

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__", ".next", "dist", "build"]);

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInsideDir(targetPath, parentDir) {
	const normTarget = path.resolve(targetPath);
	const normParent = path.resolve(parentDir);
	const rel = path.relative(
		process.platform === "win32" ? normParent.toLowerCase() : normParent,
		process.platform === "win32" ? normTarget.toLowerCase() : normTarget,
	);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a safe fallback working directory when no MCP workspace root is active.
 * Prevents relative writes from polluting `${PLUGIN_ROOT}` when Antigravity spawns
 * the MCP server with cwd inside the plugin folder.
 */
export function resolveSafeFallbackCwd(candidateCwd, pluginRoot, homeDir = os.homedir()) {
	if (candidateCwd && fs.existsSync(candidateCwd) && (!pluginRoot || !isInsideDir(candidateCwd, pluginRoot))) {
		return path.resolve(candidateCwd);
	}
	const scratchDir = homeDir ? path.join(homeDir, ".gemini", "antigravity", "scratch") : "";
	if (scratchDir && fs.existsSync(scratchDir)) return scratchDir;
	if (homeDir && fs.existsSync(homeDir)) return homeDir;
	return os.tmpdir();
}

/**
 * Resolve a user-supplied path against `cwd`, ensuring consistent OS path resolution.
 */
export function resolvePath(cwd, targetPath) {
	if (typeof targetPath !== "string" || targetPath.trim() === "") {
		throw new Error("Expected a non-empty file or directory path");
	}
	return path.resolve(cwd || process.cwd(), targetPath);
}

function toPosixRel(baseDir, fullPath) {
	return path.relative(baseDir, fullPath).split(path.sep).join("/");
}

let cachedRgPath;
function findRgBinary() {
	if (cachedRgPath !== undefined) return cachedRgPath;
	const candidates =
		process.platform === "win32"
			? [
					"rg",
					path.join(os.homedir(), "AppData", "Local", "Microsoft", "WinGet", "Links", "rg.exe"),
					"C:\\ProgramData\\chocolatey\\bin\\rg.exe",
				]
			: ["rg", "/usr/bin/rg", "/usr/local/bin/rg"];

	for (const candidate of candidates) {
		if (candidate !== "rg" && !fs.existsSync(candidate)) continue;
		if (candidate === "rg") {
			const pathDirs = (process.env.PATH || "").split(path.delimiter);
			const ext = process.platform === "win32" ? "rg.exe" : "rg";
			const found = pathDirs.some((dir) => dir && fs.existsSync(path.join(dir, ext)));
			if (!found) continue;
		}
		cachedRgPath = candidate;
		return cachedRgPath;
	}
	cachedRgPath = null;
	return cachedRgPath;
}

const UTF8_CHILD_ENV = {
	PYTHONUTF8: "1",
	PYTHONIOENCODING: "utf-8",
	LANG: "C.UTF-8",
};

function findGitBash() {
	if (process.platform !== "win32") return "/bin/bash";
	const candidates = [
		process.env.GIT_BASH,
		"C:\\Program Files\\Git\\bin\\bash.exe",
		"C:\\Program Files (x86)\\Git\\bin\\bash.exe",
		path.join(os.homedir(), "AppData", "Local", "Programs", "Git", "bin", "bash.exe"),
	].filter(Boolean);
	return candidates.find((p) => fs.existsSync(p)) || null;
}

let cachedPythonPath;
function findPythonBinary() {
	if (cachedPythonPath !== undefined) return cachedPythonPath;
	if (process.env.PYTHON && fs.existsSync(process.env.PYTHON)) {
		cachedPythonPath = process.env.PYTHON;
		return cachedPythonPath;
	}
	if (process.platform === "win32") {
		const pathDirs = (process.env.PATH || "").split(path.delimiter);
		for (const exe of ["python.exe", "python3.exe", "py.exe"]) {
			for (const dir of pathDirs) {
				if (!dir || /\\Microsoft\\WindowsApps\\?$/i.test(dir)) continue;
				const full = path.join(dir, exe);
				if (fs.existsSync(full)) {
					cachedPythonPath = full;
					return cachedPythonPath;
				}
			}
		}
		cachedPythonPath = "python";
		return cachedPythonPath;
	}
	cachedPythonPath = "python3";
	return cachedPythonPath;
}

function globToRegex(pattern) {
	const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
	let regex = "^";
	let i = 0;
	while (i < normalized.length) {
		const ch = normalized[i];
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 3;
					continue;
				}
				regex += ".*";
				i += 2;
				continue;
			}
			regex += "[^/]*";
		} else if (ch === "?") {
			regex += "[^/]";
		} else if (ch === "{") {
			const close = normalized.indexOf("}", i + 1);
			if (close !== -1) {
				const alts = normalized
					.slice(i + 1, close)
					.split(",")
					.map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"));
				regex += `(?:${alts.join("|")})`;
				i = close + 1;
				continue;
			}
			regex += "\\{";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
		i += 1;
	}
	regex += "$";
	return new RegExp(regex);
}

async function walkFiles(rootDir, { hidden = false, limit = 5000 } = {}) {
	const results = [];
	const stack = [rootDir];
	while (stack.length > 0 && results.length < limit) {
		const current = stack.pop();
		let entries;
		try {
			entries = await fsp.readdir(current, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!hidden && entry.name.startsWith(".")) continue;
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) stack.push(full);
			} else if (entry.isFile()) {
				results.push(full);
				if (results.length >= limit) break;
			}
		}
	}
	return results;
}

function killChildTree(child) {
	const pid = child?.pid;
	if (!pid) return;
	if (process.platform === "win32") {
		try {
			spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			}).on("error", () => {});
		} catch {
			// Ignore cleanup failure
		}
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			// Ignore cleanup failure
		}
	}
}

function capBufferOutput(buf) {
	if (buf.length <= MAX_SHELL_OUTPUT_BYTES) {
		return { text: buf.toString("utf8"), truncated: false };
	}
	const head = buf.subarray(0, HALF_SHELL_OUTPUT_BYTES).toString("utf8");
	const tail = buf.subarray(buf.length - HALF_SHELL_OUTPUT_BYTES).toString("utf8");
	const omitted = buf.length - MAX_SHELL_OUTPUT_BYTES;
	return {
		text: `${head}\n... [truncated ${omitted} bytes] ...\n${tail}`,
		truncated: true,
	};
}

let cmdLogWriteSeq = 0;
let lastCmdLogGcAt = 0;

async function persistOverflowLog(stdoutBuf, stderrBuf) {
	const logDir = path.join(os.tmpdir(), "agy-codemode");
	await fsp.mkdir(logDir, { recursive: true });
	const fileName = `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`;
	const logPath = path.join(logDir, fileName);
	const parts = [stdoutBuf];
	if (stderrBuf.length > 0) {
		parts.push(Buffer.from("\n--- STDERR ---\n", "utf8"), stderrBuf);
	}
	await fsp.writeFile(logPath, Buffer.concat(parts));
	cmdLogWriteSeq++;
	const now = Date.now();
	if (cmdLogWriteSeq % 16 === 0 || now - lastCmdLogGcAt >= 5 * 60 * 1000) {
		lastCmdLogGcAt = now;
		void gcDirectoryFiles(logDir, {
			nameRx: /^(?:out-[\w-]+\.txt|cmd-[\w-]+\.log)$/i,
			now,
			ttlMs: 24 * 60 * 60 * 1000,
			maxTotalBytes: 64 * 1024 * 1024,
			maxFiles: 256,
			keepName: fileName,
		});
	}
	return logPath;
}

function runSpawnedProcess(executable, spawnArgs, { cwd, env, timeoutMs, signal, stdin }) {
	const startedAt = Date.now();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Command aborted"));
			return;
		}
		const hasStdin = stdin !== undefined;
		const child = spawn(executable, spawnArgs, {
			cwd,
			env,
			stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
			windowsHide: true,
			detached: process.platform !== "win32",
		});
		if (hasStdin) {
			child.stdin?.on("error", () => {});
			child.stdin?.end(stdin, typeof stdin === "string" ? "utf8" : undefined);
		}

		const stdoutChunks = [];
		const stderrChunks = [];
		let settled = false;
		let timedOut = false;

		const finishError = (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			reject(err);
		};

		const onAbort = () => {
			killChildTree(child);
			finishError(new Error("Command aborted"));
		};

		const timer =
			Number.isFinite(timeoutMs) && timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						killChildTree(child);
					}, timeoutMs)
				: null;
		if (timer) timer.unref();
		signal?.addEventListener("abort", onAbort, { once: true });

		let stdoutBytes = 0;
		let stderrBytes = 0;
		child.stdout?.on("data", (chunk) => {
			if (stdoutBytes >= MAX_STREAM_CAPTURE_BYTES) return;
			const take = chunk.length + stdoutBytes > MAX_STREAM_CAPTURE_BYTES
				? chunk.subarray(0, MAX_STREAM_CAPTURE_BYTES - stdoutBytes)
				: chunk;
			stdoutChunks.push(take);
			stdoutBytes += take.length;
		});
		child.stderr?.on("data", (chunk) => {
			if (stderrBytes >= MAX_STREAM_CAPTURE_BYTES) return;
			const take = chunk.length + stderrBytes > MAX_STREAM_CAPTURE_BYTES
				? chunk.subarray(0, MAX_STREAM_CAPTURE_BYTES - stderrBytes)
				: chunk;
			stderrChunks.push(take);
			stderrBytes += take.length;
		});

		child.on("error", (err) => {
			finishError(new Error(`Failed to execute ${executable}: ${err.message}`));
		});

		child.on("close", async (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);

			const stdoutBuf = Buffer.concat(stdoutChunks);
			const stderrBuf = Buffer.concat(stderrChunks);
			if (timedOut) {
				reject(new Error(`Command timed out after ${timeoutMs}ms`));
				return;
			}
			const out = capBufferOutput(stdoutBuf);
			const err = capBufferOutput(stderrBuf);
			const truncated = out.truncated || err.truncated;
			let fullOutputPath;
			if (truncated) {
				try {
					fullOutputPath = await persistOverflowLog(stdoutBuf, stderrBuf);
				} catch {
					// Best-effort log save
				}
			}
			resolve({
				stdout: out.text,
				stderr: err.text,
				exitCode: typeof code === "number" ? code : 1,
				wallMs: Date.now() - startedAt,
				truncated,
				...(fullOutputPath ? { fullOutputPath } : {}),
			});
		});
	});
}

function normalizePositionalOrObject(rawArgs, mapper) {
	if (Array.isArray(rawArgs)) {
		if (rawArgs.length === 1 && isPlainObject(rawArgs[0])) {
			return rawArgs[0];
		}
		return mapper(...rawArgs);
	}
	return isPlainObject(rawArgs) ? rawArgs : mapper(rawArgs);
}

async function execRead(cwd, input) {
	const { path: targetPath, startLine, endLine, maxBytes = DEFAULT_READ_MAX_BYTES } = input;
	const fullPath = resolvePath(cwd, targetPath);
	const raw = await fsp.readFile(fullPath);

	if (startLine !== undefined || endLine !== undefined) {
		const lines = raw.toString("utf8").replace(/\r\n/g, "\n").split("\n");
		const startIdx = Math.max(0, (Number(startLine) || 1) - 1);
		const endIdx = endLine !== undefined ? Number(endLine) : lines.length;
		const sliced = lines.slice(startIdx, endIdx).join("\n");
		const buf = Buffer.from(sliced, "utf8");
		return buf.length > maxBytes ? buf.subarray(0, maxBytes).toString("utf8") : sliced;
	}

	if (raw.length > maxBytes) {
		return `${raw.subarray(0, maxBytes).toString("utf8")}\n... [truncated ${raw.length - maxBytes} bytes]`;
	}
	return raw.toString("utf8");
}

async function execReadJson(cwd, input) {
	const fullPath = resolvePath(cwd, input.path);
	const content = await fsp.readFile(fullPath, "utf8");
	return JSON.parse(content);
}

async function execWrite(cwd, input) {
	const fullPath = resolvePath(cwd, input.path);
	const contentStr = typeof input.content === "string" ? input.content : JSON.stringify(input.content, null, 2);
	await fsp.mkdir(path.dirname(fullPath), { recursive: true });
	if (input.append) {
		await fsp.appendFile(fullPath, contentStr, "utf8");
	} else {
		await fsp.writeFile(fullPath, contentStr, "utf8");
	}
	return { path: fullPath, bytes: Buffer.byteLength(contentStr, "utf8") };
}

async function execEdit(cwd, input) {
	const { path: targetPath, oldText, newText, replaceAll = false } = input;
	if (typeof oldText !== "string" || oldText.length === 0) {
		throw new Error("edit requires a non-empty oldText string");
	}
	if (typeof newText !== "string") {
		throw new Error("edit requires a newText string");
	}
	const fullPath = resolvePath(cwd, targetPath);
	const original = await fsp.readFile(fullPath, "utf8");
	const linesBefore = original.split(/\r?\n/).length;

	let count = 0;
	let searchIdx = 0;
	while (true) {
		const hit = original.indexOf(oldText, searchIdx);
		if (hit === -1) break;
		count += 1;
		searchIdx = hit + oldText.length;
		if (count > 1 && !replaceAll) break;
	}

	if (count === 0) {
		throw new Error(`oldText not found in ${fullPath}`);
	}
	if (count > 1 && !replaceAll) {
		throw new Error(`oldText matched multiple times in ${fullPath}; pass replaceAll: true or provide more context`);
	}

	const updated = replaceAll ? original.split(oldText).join(newText) : original.replace(oldText, newText);
	const tmpPath = `${fullPath}.tmp-${process.pid}-${Date.now()}`;
	await fsp.writeFile(tmpPath, updated, "utf8");
	await fsp.rename(tmpPath, fullPath);

	return {
		path: fullPath,
		replacements: count,
		linesBefore,
		linesAfter: updated.split(/\r?\n/).length,
	};
}

async function execLs(cwd, input) {
	const dirPath = input?.path ? resolvePath(cwd, input.path) : cwd;
	const showAll = Boolean(input?.all);
	const dirents = await fsp.readdir(dirPath, { withFileTypes: true });
	const entries = [];
	for (const d of dirents) {
		if (!showAll && d.name.startsWith(".")) continue;
		const full = path.join(dirPath, d.name);
		let type = "other";
		if (d.isFile()) type = "file";
		else if (d.isDirectory()) type = "dir";
		else if (d.isSymbolicLink()) type = "symlink";
		let size = 0;
		if (type === "file") {
			try {
				size = (await fsp.stat(full)).size;
			} catch {
				size = 0;
			}
		}
		entries.push({ name: d.name, type, size });
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	return entries;
}

async function execGlob(defaultCwd, input, signal) {
	const pattern = input?.pattern;
	if (typeof pattern !== "string" || pattern.trim() === "") {
		throw new Error("glob requires a non-empty pattern string");
	}
	const baseDir = input.cwd ? resolvePath(defaultCwd, input.cwd) : defaultCwd;
	const limit = Math.max(1, Number(input.limit) || DEFAULT_GLOB_LIMIT);
	const hidden = Boolean(input.hidden);

	const rg = findRgBinary();
	if (rg) {
		const args = ["--files", "--glob", pattern];
		if (hidden) args.push("--hidden");
		const res = await runSpawnedProcess(rg, args, {
			cwd: baseDir,
			env: process.env,
			timeoutMs: 30_000,
			signal,
		});
		if (res.exitCode !== 0 && res.exitCode !== 1) {
			throw new Error(res.stderr.trim() || `rg --files failed with exit ${res.exitCode}`);
		}
		return res.stdout
			.replace(/\r\n/g, "\n")
			.split("\n")
			.map((line) => line.replace(/\\/g, "/").trim())
			.filter(Boolean)
			.sort()
			.slice(0, limit);
	}

	const rx = globToRegex(pattern);
	const files = await walkFiles(baseDir, { hidden, limit: limit * 10 });
	return files
		.map((f) => toPosixRel(baseDir, f))
		.filter((rel) => rx.test(rel))
		.sort()
		.slice(0, limit);
}

async function execGrep(defaultCwd, input, signal) {
	const pattern = input?.pattern;
	if (typeof pattern !== "string" || pattern.length === 0) {
		throw new Error("grep requires a non-empty pattern string");
	}
	const targetDir = input.path ? resolvePath(defaultCwd, input.path) : defaultCwd;
	const limit = Math.max(1, Number(input.limit) || DEFAULT_GREP_LIMIT);
	const filesOnly = Boolean(input.filesOnly);
	const ignoreCase = Boolean(input.ignoreCase);
	const fixedStrings = Boolean(input.fixedStrings);
	const globPattern = input.glob;

	const formatFile = (rawFile) => {
		const cleaned = rawFile.replace(/^\.\//, "").replace(/^\.\\/, "");
		const abs = path.resolve(targetDir, cleaned);
		const relToDefault = toPosixRel(defaultCwd, abs);
		return relToDefault.startsWith("..") ? abs.split(path.sep).join("/") : relToDefault;
	};

	const rg = findRgBinary();
	if (rg) {
		const args = filesOnly
			? ["--files-with-matches", "--color=never"]
			: ["--no-heading", "--line-number", "--color=never"];
		if (ignoreCase) args.push("-i");
		if (fixedStrings) args.push("-F");
		if (globPattern) args.push("--glob", globPattern);
		args.push("--", pattern, ".");

		const res = await runSpawnedProcess(rg, args, {
			cwd: targetDir,
			env: process.env,
			timeoutMs: 30_000,
			signal,
		});
		if (res.exitCode !== 0 && res.exitCode !== 1) {
			throw new Error(res.stderr.trim() || `rg failed with exit ${res.exitCode}`);
		}
		const lines = res.stdout
			.replace(/\r\n/g, "\n")
			.split("\n")
			.filter(Boolean);

		if (filesOnly) {
			return lines.map(formatFile).slice(0, limit);
		}

		const matches = [];
		const filesSet = new Set();
		for (const line of lines) {
			const match = line.match(/^(.+?):(\d+):(.*)$/);
			if (!match) continue;
			const file = formatFile(match[1]);
			filesSet.add(file);
			if (matches.length < limit) {
				matches.push({ file, line: Number(match[2]), text: match[3] });
			}
		}
		return {
			matches,
			files: [...filesSet],
			totalMatches: lines.length,
			truncated: lines.length > limit,
		};
	}

	const flags = ignoreCase ? "i" : "";
	const needle = fixedStrings ? null : new RegExp(pattern, flags);
	const globRx = globPattern ? globToRegex(globPattern) : null;
	const files = await walkFiles(targetDir, { limit: 2000 });
	const matches = [];
	const filesSet = new Set();
	let totalMatches = 0;

	for (const full of files) {
		const rel = toPosixRel(targetDir, full);
		if (globRx && !globRx.test(rel)) continue;
		const displayPath = formatFile(rel);
		let content;
		try {
			content = await fsp.readFile(full, "utf8");
		} catch {
			continue;
		}
		const lines = content.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const text = lines[i];
			const hit = fixedStrings
				? ignoreCase
					? text.toLowerCase().includes(pattern.toLowerCase())
					: text.includes(pattern)
				: needle.test(text);
			if (!hit) continue;
			totalMatches += 1;
			filesSet.add(displayPath);
			if (matches.length < limit) {
				matches.push({ file: displayPath, line: i + 1, text });
			}
		}
	}

	if (filesOnly) {
		return [...filesSet].slice(0, limit);
	}
	return {
		matches,
		files: [...filesSet],
		totalMatches,
		truncated: totalMatches > limit,
	};
}

function assertSafeCommand(command) {
	if (typeof command !== "string" || command.trim() === "") {
		throw new Error("Command must be a non-empty string");
	}
	if (CATASTROPHIC_RX.test(command)) {
		throw new Error("Blocked catastrophic recursive root deletion command");
	}
}

async function execBash(defaultCwd, input, signal) {
	const command = input?.command;
	assertSafeCommand(command);
	const cwd = input.cwd ? resolvePath(defaultCwd, input.cwd) : defaultCwd;
	const timeoutMs = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_SHELL_TIMEOUT_MS;
	const env = {
		...process.env,
		...UTF8_CHILD_ENV,
		...(isPlainObject(input.env) ? input.env : {}),
		MSYS_NO_PATHCONV: "1",
		MSYS2_ARG_CONV_EXCL: "*",
	};

	const bashExe = findGitBash();
	if (bashExe) {
		return runSpawnedProcess(bashExe, ["-lc", command], { cwd, env, timeoutMs, signal });
	}
	return execPwsh(defaultCwd, input, signal);
}

async function execPwsh(defaultCwd, input, signal) {
	const command = input?.command;
	assertSafeCommand(command);
	const cwd = input.cwd ? resolvePath(defaultCwd, input.cwd) : defaultCwd;
	const timeoutMs = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_SHELL_TIMEOUT_MS;
	const env = {
		...process.env,
		...UTF8_CHILD_ENV,
		...(isPlainObject(input.env) ? input.env : {}),
	};
	const wrapped = `$__u8 = New-Object System.Text.UTF8Encoding($false); [Console]::OutputEncoding = $__u8; [Console]::InputEncoding = $__u8; $OutputEncoding = $__u8;\n${command}`;
	const pwshBin = process.platform === "win32" ? "powershell.exe" : "pwsh";
	return runSpawnedProcess(
		pwshBin,
		["-NoProfile", "-NonInteractive", "-Command", wrapped],
		{ cwd, env, timeoutMs, signal },
	);
}

async function execPython(defaultCwd, input, signal) {
	const code = input?.code ?? input?.script;
	if (typeof code !== "string" || code.trim() === "") {
		throw new Error("python requires a non-empty code string");
	}
	const cwd = input.cwd ? resolvePath(defaultCwd, input.cwd) : defaultCwd;
	const timeoutMs = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_SHELL_TIMEOUT_MS;
	const env = {
		...process.env,
		...UTF8_CHILD_ENV,
		...(isPlainObject(input.env) ? input.env : {}),
	};
	const extraArgs = Array.isArray(input.args) ? input.args.map(String) : [];
	return runSpawnedProcess(
		findPythonBinary(),
		["-X", "utf8", "-", ...extraArgs],
		{ cwd, env, timeoutMs, signal, stdin: code },
	);
}

/**
 * Build local filesystem and shell tools in both `tools.*` object-argument form
 * and Claude Code positional/spread global helper form.
 */
export function buildLocalTools(getCwd) {
	const currentCwd = () => (typeof getCwd === "function" ? getCwd() : getCwd) || process.cwd();

	const toolSpecs = [
		{
			name: "read",
			namespace: "fs",
			description: "Read a UTF-8 text file (optional 1-based inclusive startLine/endLine).",
			signature: "(pathOrArgs: string | { path: string; startLine?: number; endLine?: number; maxBytes?: number }, opts?: { startLine?: number; endLine?: number; maxBytes?: number }): Promise<string>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "File path (relative to cwd or absolute)" },
					startLine: { type: "integer", minimum: 1 },
					endLine: { type: "integer", minimum: 1 },
					maxBytes: { type: "integer", minimum: 1 },
				},
				required: ["path"],
			},
			outputSchema: { type: "string" },
			run: (args) => execRead(currentCwd(), args),
			mapPositional: (p, opts) => ({ path: p, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "readJson",
			namespace: "fs",
			description: "Read and parse a JSON file.",
			signature: "(pathOrArgs: string | { path: string }): Promise<unknown>",
			inputSchema: {
				type: "object",
				properties: { path: { type: "string" } },
				required: ["path"],
			},
			run: (args) => execReadJson(currentCwd(), args),
			mapPositional: (p) => ({ path: p }),
		},
		{
			name: "write",
			namespace: "fs",
			description: "Write or append UTF-8 content to a file, auto-creating parent directories.",
			signature: "(pathOrArgs: string | { path: string; content: string; append?: boolean }, content?: string, opts?: { append?: boolean }): Promise<{ path: string; bytes: number }>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					content: { type: "string" },
					append: { type: "boolean" },
				},
				required: ["path", "content"],
			},
			outputSchema: {
				type: "object",
				properties: { path: { type: "string" }, bytes: { type: "integer" } },
				required: ["path", "bytes"],
			},
			run: (args) => execWrite(currentCwd(), args),
			mapPositional: (p, content, opts) => ({ path: p, content, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "edit",
			namespace: "fs",
			description: "Replace exact text in a file (supports positional edit(path, oldText, newText, opts?) or object args).",
			signature: "(pathOrArgs: string | { path: string; oldText: string; newText: string; replaceAll?: boolean }, oldText?: string, newText?: string, opts?: { replaceAll?: boolean }): Promise<{ path: string; replacements: number; linesBefore: number; linesAfter: number }>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					oldText: { type: "string" },
					newText: { type: "string" },
					replaceAll: { type: "boolean" },
				},
				required: ["path", "oldText", "newText"],
			},
			outputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					replacements: { type: "integer" },
					linesBefore: { type: "integer" },
					linesAfter: { type: "integer" },
				},
				required: ["path", "replacements", "linesBefore", "linesAfter"],
			},
			run: (args) => execEdit(currentCwd(), args),
			mapPositional: (p, oldText, newText, opts) => ({
				path: p,
				oldText,
				newText,
				...(isPlainObject(opts) ? opts : {}),
			}),
		},
		{
			name: "ls",
			namespace: "fs",
			description: "List directory entries sorted by name.",
			signature: "(dirOrArgs?: string | { path?: string; all?: boolean }, opts?: { all?: boolean }): Promise<Array<{ name: string; type: 'file' | 'dir' | 'symlink' | 'other'; size: number }>>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					all: { type: "boolean" },
				},
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						name: { type: "string" },
						type: { type: "string" },
						size: { type: "integer" },
					},
				},
			},
			run: (args) => execLs(currentCwd(), args),
			mapPositional: (p, opts) => ({ path: p, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "glob",
			namespace: "fs",
			description: "Find file paths matching a glob pattern using ripgrep when available.",
			signature: "(patternOrArgs: string | { pattern: string; cwd?: string; limit?: number; hidden?: boolean }, opts?: { cwd?: string; limit?: number; hidden?: boolean }): Promise<string[]>",
			inputSchema: {
				type: "object",
				properties: {
					pattern: { type: "string" },
					cwd: { type: "string" },
					limit: { type: "integer", minimum: 1 },
					hidden: { type: "boolean" },
				},
				required: ["pattern"],
			},
			outputSchema: { type: "array", items: { type: "string" } },
			run: (args, ctx) => execGlob(currentCwd(), args, ctx.signal),
			mapPositional: (pattern, opts) => ({ pattern, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "grep",
			namespace: "fs",
			description: "Search file contents with ripgrep; returns matching lines or file paths when filesOnly=true.",
			signature: "(patternOrArgs: string | { pattern: string; path?: string; glob?: string; fixedStrings?: boolean; ignoreCase?: boolean; limit?: number; filesOnly?: boolean }, opts?: { path?: string; glob?: string; fixedStrings?: boolean; ignoreCase?: boolean; limit?: number; filesOnly?: boolean }): Promise<string[] | { matches: Array<{ file: string; line: number; text: string }>; files: string[]; totalMatches: number; truncated: boolean }>",
			inputSchema: {
				type: "object",
				properties: {
					pattern: { type: "string" },
					path: { type: "string" },
					glob: { type: "string" },
					fixedStrings: { type: "boolean" },
					ignoreCase: { type: "boolean" },
					limit: { type: "integer", minimum: 1 },
					filesOnly: { type: "boolean" },
				},
				required: ["pattern"],
			},
			run: (args, ctx) => execGrep(currentCwd(), args, ctx.signal),
			mapPositional: (pattern, opts) => ({ pattern, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "bash",
			namespace: "shell",
			description: "Run a shell command in Git Bash (or PowerShell fallback) with 1 MiB output cap and timeout protection.",
			signature: "(commandOrArgs: string | { command: string; cwd?: string; timeoutMs?: number; env?: Record<string, string> }, opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<{ stdout: string; stderr: string; exitCode: number; wallMs: number; truncated: boolean; fullOutputPath?: string }>",
			inputSchema: {
				type: "object",
				properties: {
					command: { type: "string" },
					cwd: { type: "string" },
					timeoutMs: { type: "integer", minimum: 1 },
					env: { type: "object" },
				},
				required: ["command"],
			},
			outputSchema: {
				type: "object",
				properties: {
					stdout: { type: "string" },
					stderr: { type: "string" },
					exitCode: { type: "integer" },
					wallMs: { type: "integer" },
					truncated: { type: "boolean" },
					fullOutputPath: { type: "string" },
				},
				required: ["stdout", "stderr", "exitCode", "wallMs", "truncated"],
			},
			run: (args, ctx) => execBash(currentCwd(), args, ctx.signal),
			mapPositional: (command, opts) => ({ command, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "pwsh",
			namespace: "shell",
			description: "Run a Windows PowerShell command with UTF-8 encoding and 1 MiB output cap.",
			signature: "(commandOrArgs: string | { command: string; cwd?: string; timeoutMs?: number; env?: Record<string, string> }, opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<{ stdout: string; stderr: string; exitCode: number; wallMs: number; truncated: boolean; fullOutputPath?: string }>",
			inputSchema: {
				type: "object",
				properties: {
					command: { type: "string" },
					cwd: { type: "string" },
					timeoutMs: { type: "integer", minimum: 1 },
					env: { type: "object" },
				},
				required: ["command"],
			},
			outputSchema: {
				type: "object",
				properties: {
					stdout: { type: "string" },
					stderr: { type: "string" },
					exitCode: { type: "integer" },
					wallMs: { type: "integer" },
					truncated: { type: "boolean" },
					fullOutputPath: { type: "string" },
				},
				required: ["stdout", "stderr", "exitCode", "wallMs", "truncated"],
			},
			run: (args, ctx) => execPwsh(currentCwd(), args, ctx.signal),
			mapPositional: (command, opts) => ({ command, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "python",
			namespace: "shell",
			description: "Run Python code directly via UTF-8 stdin with no shell quoting or BOM.",
			signature: "(codeOrArgs: string | { code: string; args?: string[]; cwd?: string; timeoutMs?: number; env?: Record<string, string> }, opts?: { args?: string[]; cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<{ stdout: string; stderr: string; exitCode: number; wallMs: number; truncated: boolean; fullOutputPath?: string }>",
			inputSchema: {
				type: "object",
				properties: {
					code: { type: "string" },
					args: { type: "array", items: { type: "string" } },
					cwd: { type: "string" },
					timeoutMs: { type: "integer", minimum: 1 },
					env: { type: "object" },
				},
				required: ["code"],
			},
			outputSchema: {
				type: "object",
				properties: {
					stdout: { type: "string" },
					stderr: { type: "string" },
					exitCode: { type: "integer" },
					wallMs: { type: "integer" },
					truncated: { type: "boolean" },
					fullOutputPath: { type: "string" },
				},
				required: ["stdout", "stderr", "exitCode", "wallMs", "truncated"],
			},
			run: (args, ctx) => execPython(currentCwd(), args, ctx.signal),
			mapPositional: (code, opts) => ({ code, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "fetchDigest",
			namespace: "web",
			description:
				"Fetch HTTP(S) URL with 1-hour cache + ETag 304 + SSRF guard and distill HTML/JSON/Markdown into a compact line-numbered map or targeted drill-down (query/section/find/lines).",
			signature:
				"(urlOrArgs: string | { url: string; query?: string; section?: string; find?: string; lines?: string; fresh?: boolean; maxChars?: number; timeoutMs?: number; blockPrivate?: boolean; headers?: Record<string, string>; meta?: boolean }, opts?: { query?: string; section?: string; find?: string; lines?: string; fresh?: boolean; maxChars?: number; timeoutMs?: number; blockPrivate?: boolean; headers?: Record<string, string>; meta?: boolean }): Promise<string | { text: string; url: string; status: number; cached: boolean; cacheState: string; kind: string; rawBytes: number; outChars: number; ratio: number; totalLines: number }>",
			inputSchema: {
				type: "object",
				properties: {
					url: { type: "string", description: "HTTP or HTTPS URL to fetch and distill" },
					query: { type: "string", description: "Rank and return top passages matching keywords" },
					section: { type: "string", description: "Extract a specific heading section from cached/fetched doc" },
					find: { type: "string", description: "Regex/literal line search with +-2 context lines" },
					lines: { type: "string", description: "Exact 1-based line range e.g. '120-200'" },
					fresh: { type: "boolean", description: "Bypass 1-hour cache and re-fetch" },
					maxChars: { type: "integer", minimum: 200, maximum: 24000 },
					timeoutMs: { type: "integer", minimum: 500, maximum: 60000 },
					blockPrivate: { type: "boolean", description: "Block loopback/private IPs even on direct fetch" },
					headers: { type: "object" },
					meta: { type: "boolean", description: "Return metadata object instead of plain string" },
				},
				required: ["url"],
			},
			run: (args, ctx) => execFetchDigest(args, ctx.signal),
			mapPositional: (url, opts) => ({ url, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "digest",
			namespace: "text",
			description:
				"Smart distiller for large JSON, HTML, Markdown, diffs, or logs: builds a compact schema/structural map or extracts via query/section/find/lines.",
			signature:
				"(textOrArgs: string | { text: string; kind?: string; query?: string; section?: string; find?: string; lines?: string; maxChars?: number; meta?: boolean }, opts?: { kind?: string; query?: string; section?: string; find?: string; lines?: string; maxChars?: number; meta?: boolean }): Promise<string | { text: string; kind: string; rawChars: number; outChars: number; ratio: number; totalLines: number }>",
			inputSchema: {
				type: "object",
				properties: {
					text: { type: "string" },
					kind: { type: "string", enum: ["json", "html", "markdown", "diff", "log", "text"] },
					query: { type: "string" },
					section: { type: "string" },
					find: { type: "string" },
					lines: { type: "string" },
					maxChars: { type: "integer", minimum: 200, maximum: 24000 },
					meta: { type: "boolean" },
				},
				required: ["text"],
			},
			run: async (args) => {
				const raw = isPlainObject(args) ? args.text : args;
				const res = smartDigest(raw, isPlainObject(args) ? args : {});
				return isPlainObject(args) && args.meta ? res : res.text;
			},
			mapPositional: (text, opts) => ({ text, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "compact",
			namespace: "text",
			description:
				"Compact noisy build/test/runtime logs: strips ANSI/progress bars, collapses repetitive lines, and preserves 100% of error lines.",
			signature: "(textOrArgs: string | { text: string; maxChars?: number }, opts?: { maxChars?: number }): Promise<string>",
			inputSchema: {
				type: "object",
				properties: {
					text: { type: "string" },
					maxChars: { type: "integer", minimum: 200, maximum: 24000 },
				},
				required: ["text"],
			},
			outputSchema: { type: "string" },
			run: async (args) => {
				const raw = isPlainObject(args) ? args.text : args;
				const maxChars = isPlainObject(args) ? args.maxChars : undefined;
				return compactLog(typeof raw === "string" ? raw : String(raw ?? ""), { maxChars });
			},
			mapPositional: (text, opts) => ({ text, ...(isPlainObject(opts) ? opts : {}) }),
		},
	];

	const tools = toolSpecs.map((spec) => ({
		name: spec.name,
		namespace: spec.namespace,
		description: spec.description,
		inputSchema: spec.inputSchema,
		...(spec.outputSchema ? { outputSchema: spec.outputSchema } : {}),
		execute: (args, ctx) => spec.run(isPlainObject(args) ? args : spec.mapPositional(args), ctx),
	}));

	const globals = toolSpecs.map((spec) => ({
		name: spec.name,
		description: spec.description,
		signature: spec.signature,
		spread: true,
		execute: (rawArgs, ctx) => spec.run(normalizePositionalOrObject(rawArgs, spec.mapPositional), ctx),
	}));

	const bashSpec = toolSpecs.find((s) => s.name === "bash");
	globals.push({
		name: "sh",
		description: "Alias for bash().",
		signature: bashSpec.signature,
		spread: true,
		execute: (rawArgs, ctx) => bashSpec.run(normalizePositionalOrObject(rawArgs, bashSpec.mapPositional), ctx),
	});

	const pythonSpec = toolSpecs.find((s) => s.name === "python");
	globals.push({
		name: "py",
		description: "Alias for python().",
		signature: pythonSpec.signature,
		spread: true,
		execute: (rawArgs, ctx) => pythonSpec.run(normalizePositionalOrObject(rawArgs, pythonSpec.mapPositional), ctx),
	});

	return { tools, globals, specs: toolSpecs };
}
