// The Sessions view: a webview list of Pi's saved sessions for this workspace, grouped by day, with live status for open chats.
"use strict";

const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

// Pi's session folder: its own env overrides first, then the default. (A custom `sessionDir` in Pi's
// settings.json is not read yet.)
const SESSIONS_ROOT = process.env.PI_CODING_AGENT_SESSION_DIR
	? process.env.PI_CODING_AGENT_SESSION_DIR
	: process.env.PI_CODING_AGENT_DIR
		? path.join(process.env.PI_CODING_AGENT_DIR, "sessions")
		: path.join(os.homedir(), ".pi", "agent", "sessions");

const norm = (p) => path.resolve(p || "").toLowerCase();
const cache = new Map(); // file -> {mtimeMs, size, info}

/**
 * Only ever touch files inside Pi's sessions folder. Paths also come from inside session files (a fork's
 * `parentSession`), and a crafted one could name a network share: on Windows merely reading it can send the
 * user's credentials to that server. So anything outside the folder (including any \\server path) is refused.
 */
function inSessionsRoot(file) {
	if (!(typeof file === "string" && path.isAbsolute(file) && !/^[\\/]{2}/.test(file) && file.endsWith(".jsonl") && norm(file).startsWith(norm(SESSIONS_ROOT) + path.sep))) return false;
	return !viaLink(file);
}

/**
 * True when the file, or a folder between it and the sessions root, is a symlink or junction (which could
 * point a "local" path anywhere, a network share included). lstat looks at the link itself without following
 * it, so this check never touches the target.
 */
function viaLink(file) {
	// Walk from the sessions root DOWN to the file, checking each step before going through it: lstat on a deeper
	// path would already pass through a linked folder above it. Stop at the first link. A step that doesn't
	// exist means nothing below it exists either, and no link was crossed to get there.
	const rel = path.relative(path.resolve(SESSIONS_ROOT), path.resolve(file));
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return true; // not under the root: treat as unsafe
	let p = path.resolve(SESSIONS_ROOT);
	for (const part of rel.split(path.sep)) {
		p = path.join(p, part);
		let st;
		try {
			st = fs.lstatSync(p);
		} catch {
			return false;
		}
		if (st.isSymbolicLink()) return true;
	}
	return false;
}

/** A session header's working folder, if it is a plain local absolute path (else undefined). */
function safeCwd(cwd) {
	if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return undefined;
	if (/^[\\/]{2}/.test(cwd) || /^[\\/]{2}/.test(path.resolve(cwd))) return undefined; // no network paths
	return cwd;
}

/** Read what the list needs from one session file: folder, name, first message, message count. */
function readSession(file) {
	if (!inSessionsRoot(file)) return undefined;
	let st;
	try {
		st = fs.statSync(file);
	} catch {
		return undefined;
	}
	const hit = cache.get(file);
	if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.info;
	const info = { file, mtime: st.mtimeMs, cwd: undefined, parent: undefined, name: undefined, firstMessage: undefined, userMessages: 0 };
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	for (const line of text.split("\n")) {
		if (!line) continue;
		// Cheap prefilter: most lines are assistant output or tool results, which the list doesn't need.
		if (!line.includes('"type":"session"') && !line.includes('"session_info"') && !line.includes('"role":"user"')) continue;
		let r;
		try {
			r = JSON.parse(line);
		} catch {
			continue;
		}
		// Header fields come from the file: keep the working folder only if it's a local absolute path, and the
		// parent only as a string (it's re-checked with inSessionsRoot before anything reads it).
		if (r.type === "session") { info.cwd = safeCwd(r.cwd); info.parent = typeof r.parentSession === "string" ? r.parentSession : undefined; }
		else if (r.type === "session_info") info.name = r.name || undefined;
		else if (r.type === "message" && r.message?.role === "user") {
			info.userMessages++;
			if (!info.firstMessage) {
				const c = r.message.content;
				const t = typeof c === "string" ? c : (c || []).filter((x) => x.type === "text").map((x) => x.text).join(" ");
				info.firstMessage = t.trim().slice(0, 4000);
			}
		}
	}
	cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, info });
	return info;
}

/** The words of a chat: the user's messages and Pi's replies (not thinking or tool output), cached by file change. */
const textCache = new Map(); // file -> {mtimeMs, size, text, lower}
function transcriptText(file) {
	if (!inSessionsRoot(file)) return undefined;
	let st;
	try {
		st = fs.statSync(file);
	} catch {
		return undefined;
	}
	const hit = textCache.get(file);
	if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
	const parts = [];
	let raw = "";
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	for (const line of raw.split("\n")) {
		if (!line.includes('"role":"user"') && !line.includes('"role":"assistant"')) continue;
		let r;
		try {
			r = JSON.parse(line);
		} catch {
			continue;
		}
		const msg = r.type === "message" ? r.message : undefined;
		if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
		const c = msg.content;
		const t = typeof c === "string" ? c : (c || []).filter((x) => x.type === "text").map((x) => x.text).join("\n");
		if (t.trim()) parts.push(t.replace(/\s+/g, " ").trim());
	}
	const text = parts.join("\n");
	const entry = { mtimeMs: st.mtimeMs, size: st.size, text, lower: text.toLowerCase() };
	textCache.set(file, entry);
	return entry;
}

/** Full-text search: for each session whose words contain the query, a short snippet around the first match. */
function searchSessions(folders, query) {
	const q = String(query || "").trim().toLowerCase();
	const hits = {};
	if (q.length < 2) return hits;
	for (const s of listSessions(folders)) {
		const t = transcriptText(s.file);
		const i = t ? t.lower.indexOf(q) : -1;
		if (i < 0) continue;
		const start = Math.max(0, i - 30);
		const end = Math.min(t.text.length, i + q.length + 50);
		hits[s.file] = { before: (start > 0 ? "…" : "") + t.text.slice(start, i).replace(/\n/g, " "), match: t.text.slice(i, i + q.length), after: t.text.slice(i + q.length, end).replace(/\n/g, " ") + (end < t.text.length ? "…" : "") };
	}
	return hits;
}

/** Sessions whose folder is one of the workspace folders (all sessions when no folder is open). */
function listSessions(folders) {
	const wanted = new Set(folders.map(norm));
	const out = [];
	let dirs = [];
	try {
		dirs = fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());
	} catch {
		return out;
	}
	for (const d of dirs) {
		const dir = path.join(SESSIONS_ROOT, d.name);
		let files = [];
		try {
			files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
		} catch {
			continue;
		}
		for (const f of files) {
			const info = readSession(path.join(dir, f));
			if (!info || info.userMessages === 0) continue; // empty chats are noise
			if (wanted.size && !wanted.has(norm(info.cwd))) continue;
			out.push(info);
		}
	}
	return out.sort((a, b) => b.mtime - a.mtime);
}

/** A list label from a first message: skill runs as "/name …", everything cut near 48 characters. */
function shortLabel(text) {
	let t = String(text || "").trim();
	const skill = t.match(/^<skill name="([^"]+)"[\s\S]*?<\/skill>\s*([\s\S]*)$/) || t.match(/^<skill name="([^"]+)"/);
	if (skill) t = `/${skill[1]}${skill[2] ? " " + skill[2].trim() : ""}`;
	t = t.replace(/\s+/g, " ");
	if (t.length > 48) t = t.slice(0, 48).replace(/\s+\S*$/, "") + "…";
	return t;
}

/** A session's display title from its file: its name, else its first message. */
function sessionTitle(file) {
	const info = readSession(file);
	if (!info) return "another chat";
	return info.name || shortLabel(info.firstMessage) || "another chat";
}

function ago(ms) {
	const s = (Date.now() - ms) / 1000;
	if (s < 60) return "now";
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86400) return `${Math.floor(s / 3600)}h`;
	return `${Math.floor(s / 86400)}d`;
}

function groupOf(ms) {
	const startOfToday = new Date();
	startOfToday.setHours(0, 0, 0, 0);
	const t0 = startOfToday.getTime();
	if (ms >= t0) return "Today";
	if (ms >= t0 - 86400000) return "Yesterday";
	if (ms >= t0 - 6 * 86400000) return "Previous 7 days";
	return "Older";
}
const GROUPS = ["Today", "Yesterday", "Previous 7 days", "Older"];

const STATUS_TEXT = { working: "working", thinking: "thinking", responding: "writing", tool: "running a tool", retrying: "retrying", compacting: "compacting", question: "needs your answer", done: "done, not viewed yet", error: "error", exited: "Pi stopped", stopped: "stopped", idle: "open in a tab" };
/**
 * The row dot shows status only; selection is the row highlight. Same system as the chat tab (and Cursor/Codex
 * conventions): spinning blue ring = working, orange = needs you (a question or a permission), blue dot =
 * finished while you were away (title bold too), grey ring = open and idle, small grey dot = closed, red = error.
 */
const DOT = { idle: "openidle", stopped: "openidle", done: "unread", working: "busy", thinking: "busy", responding: "busy", tool: "busy", retrying: "busy", compacting: "busy", question: "ask", error: "err", exited: "err" };
const DOT_TEXT = { openidle: "Open in a tab", unread: "Finished while you were away", busy: "Working", ask: "Needs you (a question or a permission)", err: "Error", "": "Closed (saved history)" };

/** What the webview draws: non-empty groups of rows, newest first. `live` maps a session file to its open chat's state. */
function sessionGroups(folders, live) {
	const groups = GROUPS.map((name) => ({ name, rows: [] }));
	for (const s of listSessions(folders)) {
		const state = live.get(norm(s.file));
		const title = state?.title || s.name || shortLabel(s.firstMessage) || path.basename(s.file);
		const first = shortLabel(s.firstMessage);
		const tip = [
			title,
			`Status: ${DOT_TEXT[DOT[state?.status] || ""]}${state && state.status !== "idle" && STATUS_TEXT[state.status] ? ` (${STATUS_TEXT[state.status]})` : ""}`,
			first && first !== title && `First message: ${first}`,
			`${s.userMessages} message${s.userMessages === 1 ? "" : "s"} · ${new Date(s.mtime).toLocaleString()}`,
		].filter(Boolean).join("\n");
		groups[GROUPS.indexOf(groupOf(s.mtime))].rows.push({ file: s.file, cwd: s.cwd, title, age: ago(s.mtime), dot: DOT[state?.status] || "", dotText: DOT_TEXT[DOT[state?.status] || ""], unread: state?.status === "done", active: !!state?.active, fork: !!s.parent, tip: s.parent ? `${tip}
Fork of: ${sessionTitle(s.parent)}` : tip });
	}
	return groups.filter((g) => g.rows.length);
}

/** Markup of the view; the preview page (test/build-sessions-preview.js) uses it too. */
const viewBody = (shortcut) => `<div id="top">
  <button class="row" id="new" title="New chat in a tab"><i class="codicon codicon-add"></i><span class="t">New chat</span><span class="key">${shortcut}</span></button>
  <label class="row" id="search"><i class="codicon codicon-search"></i><input id="q" type="text" placeholder="Search" spellcheck="false" autocomplete="off"></label>
</div>
<div id="list"></div>
<div id="menu" role="menu" tabindex="-1" hidden>
  <button role="menuitem" data-act="rename">Rename</button>
  <button role="menuitem" data-act="trash">Move to Recycle Bin</button>
</div>`;

class SessionsView {
	/** @param {() => Map<string, {status:string, title?:string, active?:boolean}>} openSessions sessionFile -> live state */
	constructor(context, openSessions) {
		this.context = context;
		this.openSessions = openSessions;
		this.view = undefined;
		this._timer = undefined;
		try {
			// Watch only; Pi creates the folder itself on its first saved session.
			this._watcher = fs.watch(SESSIONS_ROOT, { recursive: true }, () => this.refresh());
		} catch {
			// No recursive watch on this platform: refresh on a timer instead.
			this._interval = setInterval(() => this.refresh(), 5000);
		}
		this._ticker = setInterval(() => this.push(), 60000); // keep "5m" ages fresh
	}

	resolveWebviewView(view) {
		this.view = view;
		view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")] };
		view.webview.onDidReceiveMessage((m) => this.onMessage(m));
		view.onDidChangeVisibility(() => this.push());
		view.onDidDispose(() => this.view === view && (this.view = undefined));
		view.webview.html = this.html(view.webview); // the page asks for the list once it has loaded
		this.push();
	}

	/** Redraw soon; called on file changes and whenever an open chat's status, title or focus changes. */
	refresh() {
		clearTimeout(this._timer);
		this._timer = setTimeout(() => this.push(), 150);
	}

	push() {
		if (!this.view) return;
		const live = this.openSessions();
		const asking = [...live.values()].filter((s) => s.status === "question").length;
		this.view.badge = asking ? { value: asking, tooltip: `${asking} Pi chat${asking > 1 ? "s" : ""} need${asking > 1 ? "" : "s"} you` } : undefined;
		if (!this.view.visible) return;
		const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
		this.view.webview.postMessage({ kind: "sessions", groups: sessionGroups(folders, live) });
	}

	onMessage(m) {
		if (m.kind === "ready") return this.push();
		if (m.kind === "new") return vscode.commands.executeCommand("piAtlas.newChat");
		if (m.kind === "search") {
			const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
			return this.view?.webview.postMessage({ kind: "searchResults", q: m.q, hits: searchSessions(folders, m.q) });
		}
		if (!m.file || !norm(m.file).startsWith(norm(SESSIONS_ROOT) + path.sep)) return; // only ever act on Pi's own session files
		if (m.kind === "open") vscode.commands.executeCommand("piAtlas.openSession", m.file, m.cwd);
		else if (m.kind === "rename") vscode.commands.executeCommand("piAtlas.renameSession", { sessionFile: m.file, label: m.label });
		else if (m.kind === "trash") vscode.commands.executeCommand("piAtlas.trashSession", { sessionFile: m.file, label: m.label });
	}

	html(w) {
		const nonce = crypto.randomBytes(16).toString("base64");
		const uri = (...p) => w.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", ...p));
		return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource}; font-src ${w.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri("codicons", "codicon.css")}">
<link rel="stylesheet" href="${uri("sessions.css")}">
<title>Pi sessions</title></head>
<body>
${viewBody(process.platform === "darwin" ? "⌥⌘N" : "Ctrl+Alt+N")}
<script nonce="${nonce}" src="${uri("sessions.js")}"></script>
</body></html>`;
	}

	dispose() {
		this._watcher?.close();
		clearTimeout(this._timer);
		clearInterval(this._interval);
		clearInterval(this._ticker);
	}
}

module.exports = { SessionsView, sessionGroups, viewBody, listSessions, readSession, sessionTitle, searchSessions, inSessionsRoot, safeCwd, norm, SESSIONS_ROOT };
