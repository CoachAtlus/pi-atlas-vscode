// One Pi process in RPC mode: spawn, strict JSONL framing, request/response correlation.
"use strict";

const cp = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { EventEmitter } = require("events");

const isWin = process.platform === "win32";
// taskkill by full path, never looked up by name (the working folder is a workspace).
const TASKKILL = path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "taskkill.exe");

/** Absolute directories on PATH, never "." or a relative entry (so nothing in the workspace can be picked up). */
function pathDirs() {
	return String(process.env.PATH || process.env.Path || "")
		.split(path.delimiter)
		.map((d) => d.trim().replace(/^"|"$/g, ""))
		.filter((d) => d && path.isAbsolute(d));
}

/**
 * Node, by absolute path. Spawning a bare "node" lets Windows find a node.exe in the child's working folder
 * (the workspace) before PATH, so a repo could plant one. Falls back to VS Code's own runtime in Node mode.
 */
let nodeCache;
function resolveNode() {
	if (nodeCache) return nodeCache;
	const names = isWin ? ["node.exe"] : ["node"];
	for (const dir of pathDirs()) {
		for (const n of names) {
			const p = path.join(dir, n);
			try {
				if (fs.statSync(p).isFile()) return (nodeCache = { cmd: p, env: process.env });
			} catch {}
		}
	}
	return (nodeCache = { cmd: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
}

/** Find Pi's CLI script from its package's own `bin` entry, so a change in Pi's file layout doesn't break us. */
function findCli(configured) {
	if (configured && path.isAbsolute(configured) && fs.existsSync(configured)) return configured;
	const roots = [];
	if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, "npm", "node_modules"));
	roots.push("/opt/homebrew/lib/node_modules", "/usr/local/lib/node_modules", path.join(os.homedir(), ".npm-global", "lib", "node_modules"));
	// Wherever a `pi` launcher sits on PATH (nvm, volta, a custom npm prefix), its package is usually beside it.
	for (const dir of pathDirs()) {
		if (!["pi", "pi.cmd", "pi.exe"].some((n) => fs.existsSync(path.join(dir, n)))) continue;
		roots.push(path.join(dir, "node_modules"), path.join(dir, "..", "lib", "node_modules"));
	}
	for (const root of roots) {
		const pkgDir = path.join(root, "@earendil-works", "pi-coding-agent");
		try {
			const bin = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).bin;
			const rel = typeof bin === "string" ? bin : bin && bin.pi;
			if (rel && fs.existsSync(path.join(pkgDir, rel))) return path.join(pkgDir, rel);
		} catch {}
	}
	return undefined;
}

class PiProcess extends EventEmitter {
	constructor({ cwd, cliPath, extraArgs }) {
		super();
		this.cwd = cwd;
		this.nextId = 1;
		this.pending = new Map();
		this.parts = [];
		this.stderrTail = "";
		this.exited = false;

		const cli = findCli(cliPath);
		const args = ["--mode", "rpc", ...(extraArgs || [])];
		// No shell, ever: arguments (session paths, titles) go to Pi exactly as given.
		this.child = cli
			? cp.spawn(resolveNode().cmd, [cli, ...args], { cwd, env: resolveNode().env, windowsHide: true })
			: cp.spawn(process.execPath, ["-e", "process.exit(127)"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true });
		if (!cli) this.notFound = true;

		this.child.stdout.on("data", (chunk) => this._onData(chunk));
		// A write to a Pi that is exiting raises EPIPE; without a listener that would crash the extension host.
		this.child.stdin.on("error", () => {});
		this.child.stderr.on("data", (chunk) => {
			this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4000);
		});
		this.child.on("error", (err) => this._onExit(null, err));
		this.child.on("exit", (code) => this._onExit(code));
	}

	_onData(chunk) {
		// Split only on LF, per Pi's RPC framing (never on U+2028/2029). Pieces of an unfinished line are kept in a
		// list and joined once its LF arrives, so a multi-megabyte line (image-heavy history) isn't recopied and
		// rescanned on every chunk.
		this.parts = this.parts || [];
		let start = 0, nl;
		while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
			this.parts.push(chunk.subarray(start, nl));
			const whole = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
			this.parts = [];
			start = nl + 1;
			this._onLine(whole.toString("utf8"));
		}
		if (start < chunk.length) this.parts.push(chunk.subarray(start));
	}

	_onLine(line) {
		if (line.endsWith("\r")) line = line.slice(0, -1);
		if (!line.trim()) return;
		let rec;
		try {
			rec = JSON.parse(line);
		} catch {
			return;
		}
		if (rec.type === "response" && rec.id && this.pending.has(rec.id)) {
			const { resolve } = this.pending.get(rec.id);
			this.pending.delete(rec.id);
			resolve(rec);
		} else {
			this.emit("record", rec);
		}
	}

	_onExit(code, err) {
		if (this.exited) return;
		this.exited = true;
		for (const { resolve } of this.pending.values()) resolve({ success: false, error: "Pi exited" });
		this.pending.clear();
		const error = this.notFound ? "Couldn't find Pi. Install it (npm install -g @earendil-works/pi-coding-agent) or set piAtlas.cliPath to Pi's cli.js." : err ? String(err.message || err) : undefined;
		this.emit("exit", { code, error, stderr: this.stderrTail });
	}

	write(obj) {
		if (this.exited || !this.child.stdin.writable) return;
		this.child.stdin.write(JSON.stringify(obj) + "\n");
	}

	/** Abort any run and end the process tree right away (window reload or quit). */
	shutdownNow() {
		if (this.exited) return Promise.resolve();
		return new Promise((resolve) => {
			this.once("exit", () => resolve());
			try {
				this.write({ type: "abort" });
				this.child.stdin.end();
			} catch {}
			try {
				if (process.platform === "win32") cp.spawn(TASKKILL, ["/PID", String(this.child.pid), "/T", "/F"], { windowsHide: true });
				else this.child.kill();
			} catch {}
			setTimeout(resolve, 1500);
		});
	}

	/** A fresh request id, for commands whose streamed events carry it (`bash` → `bash_execution_update`). */
	newId() {
		return `ext-${this.nextId++}`;
	}

	/** Send a command and wait for its response record. */
	request(type, params = {}, id = this.newId()) {
		return new Promise((resolve) => {
			if (this.exited) return resolve({ success: false, error: "Pi is not running" });
			this.pending.set(id, { resolve });
			this.write({ id, type, ...params });
		});
	}

	dispose() {
		if (this.exited) return;
		try {
			this.child.stdin.end();
		} catch {}
		const child = this.child;
		setTimeout(() => {
			if (this.exited) return;
			try {
				// On Windows, end the whole process tree so tools Pi started don't linger
				// (as pi-agent-studio does, MIT).
				if (process.platform === "win32") cp.spawn(TASKKILL, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
				else child.kill();
			} catch {}
		}, 4000);
	}
}

/**
 * One-shot `pi --print` run: no session, tools, extensions, skills or context files, so it is cheap
 * and leaves no trace. `input` goes in on stdin. Resolves to the trimmed output, or "" on failure.
 */
function runOnce({ cwd, cliPath, prompt, input, provider, model, thinking = "minimal", timeoutMs = 60000 }) {
	return new Promise((resolve) => {
		const cli = findCli(cliPath);
		const args = ["--print", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--thinking", thinking];
		if (model) args.push("--model", model);
		if (model && provider) args.push("--provider", provider);
		args.push(prompt);
		if (!cli) return resolve("");
		const child = cp.spawn(resolveNode().cmd, [cli, ...args], { cwd, env: resolveNode().env, windowsHide: true });
		child.stdin.on("error", () => {});
		let out = "";
		const timer = setTimeout(() => child.kill(), timeoutMs);
		child.stdout.on("data", (d) => (out += d.toString("utf8")));
		child.on("error", () => resolve(""));
		child.on("close", () => {
			clearTimeout(timer);
			resolve(out.trim());
		});
		child.stdin.end(input || "");
	});
}

module.exports = { PiProcess, findCli, runOnce };
