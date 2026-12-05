// Pi Atlas: chat with stock Pi in editor tabs; the sidebar lists Pi's sessions. Each chat runs its own Pi process in RPC mode.
"use strict";

const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { PiProcess, runOnce } = require("./pi-process");
const { SessionsView, norm, readSession, sessionTitle, inSessionsRoot, safeCwd } = require("./sessions");

/** Only ever start Pi on a file inside Pi's own sessions folder (a session header can name any path). */
const isSessionFile = (f) => inSessionsRoot(f);

const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const DIALOGS = new Set(["select", "confirm", "input", "editor"]);
const BUSY = new Set(["working", "thinking", "responding", "tool", "retrying", "compacting"]);
const GLYPH = { working: "⟳ ", thinking: "⟳ ", responding: "⟳ ", tool: "⟳ ", retrying: "⟳ ", compacting: "⟳ ", question: "◆ ", done: "✓ ", stopped: "■ ", error: "✕ ", exited: "✕ " }; // tab titles are plain text: ⟳ working, ◆ needs you, ✓ done, ✕ error, ■ stopped
const LABEL = { idle: "", working: "working", thinking: "thinking", responding: "writing", tool: "running tool", retrying: "retrying", compacting: "compacting", question: "needs you", done: "done", stopped: "stopped", error: "error", exited: "stopped" };

let tabCounter = 0;
const sessions = new Set();
let statusItem;
let sessionsView; // SessionsView

/** Live state of open chats, keyed by session file, for the Sessions view. */
function openSessionStates() {
	const m = new Map();
	for (const s of sessions) if (s.sessionFile) m.set(norm(s.sessionFile), { status: s.status, title: s.sessionName, active: s.host.isActive() });
	return m;
}

function workspaceCwd() {
	const active = vscode.window.activeTextEditor?.document?.uri;
	const folder = (active && vscode.workspace.getWorkspaceFolder(active)) || vscode.workspace.workspaceFolders?.[0];
	return folder ? folder.uri.fsPath : os.homedir();
}

function updateStatusBar() {
	if (!statusItem) return;
	const all = [...sessions];
	const asking = all.filter((s) => s.status === "question").length;
	const busy = all.filter((s) => BUSY.has(s.status)).length;
	statusItem.text = asking ? `$(comment-discussion) Pi: ${asking} asking` : busy ? `$(sync~spin) Pi: ${busy} working` : `$(hubot) Pi`;
	statusItem.tooltip = "New Pi chat tab (Ctrl+Alt+N)";
}

/** Hosts: an editor tab (WebviewPanel) or the sidebar (WebviewView). Each shows a title and a status. */
function panelHost(panel, defaultName) {
	let title = defaultName, status = "idle";
	const render = () => (panel.title = `${GLYPH[status] || ""}${title}`);
	return {
		kind: "tab",
		webview: panel.webview,
		get name() { return title; },
		setStatus(s) { status = s; render(); },
		setTitle(t) { title = t || defaultName; render(); },
		isActive: () => panel.active,
		reveal: () => panel.reveal(),
		close: () => panel.dispose(),
	};
}
/** A short tab title from the first message: its first line, cut at a word near 40 characters. */
function titleFrom(text) {
	let t = String(text || "").trim().split("\n")[0].replace(/\s+/g, " ");
	if (!t) return undefined;
	if (t.length > 40) t = t.slice(0, 40).replace(/\s+\S*$/, "") + "…";
	return t;
}

class ChatSession {
	constructor(context, host, opts = {}) {
		this.context = context;
		this.host = host;
		this.resumeFile = opts.sessionFile && fs.existsSync(opts.sessionFile) ? opts.sessionFile : undefined;
		this.startCwd = opts.cwd;
		this.pendingFork = opts.forkAt; // set when this tab was opened to fork another chat
		// A fork tab starts its Pi on the ORIGINAL file and only moves to the new one once Pi has forked. Until
		// then it must not count as that chat (findOpen), and it accepts no input that could write to the original.
		this.forking = !!opts.forkAt;
		this.onSessionFile = opts.onSessionFile;
		// Known from the start when resuming, so a second click on the same session finds this tab
		// instead of starting another Pi on the same file.
		this.sessionFile = this.forking ? undefined : this.resumeFile;
		this.sessionName = undefined;
		this.status = "idle";
		this.statusDetail = "";
		this.lastError = undefined;
		this.isStreaming = false;
		this.disposed = false;

		host.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")] };
		host.webview.html = this.html();
		host.webview.onDidReceiveMessage((m) => this.onWebviewMessage(m));

		// The saved working folder comes from a session file: use it only if it is a local folder that exists.
		const saved = safeCwd(this.startCwd);
		this.cwd = saved && fs.existsSync(saved) ? saved : workspaceCwd();
		this.startPi();
		sessions.add(this);
		updateStatusBar();
	}

	startPi() {
		const cfg = vscode.workspace.getConfiguration("piAtlas");
		const extraArgs = [...(cfg.get("extraArgs") || []), ...(this.resumeFile ? ["--session", this.resumeFile] : [])];
		this.pi = new PiProcess({ cwd: this.cwd, cliPath: cfg.get("cliPath"), extraArgs });
		this.pi.on("record", (rec) => this.onRecord(rec));
		this.pi.on("exit", (info) => {
			if (this.disposed) return;
			this.setStatus("exited", info.error || (info.stderr || "").trim().split("\n").slice(-3).join(" ") || `exit code ${info.code}`);
			this.post({ kind: "exit", info });
		});
	}

	post(msg) {
		if (!this.disposed) this.host.webview.postMessage(msg);
	}

	setStatus(status, detail = "") {
		// While a question is waiting for an answer, progress updates must not hide "needs you".
		if (this.openDialogs > 0 && this.status === "question" && ["working", "thinking", "responding", "tool", "retrying", "compacting"].includes(status)) return;
		if (status === this.status && detail === this.statusDetail) return;
		this.status = status;
		this.statusDetail = detail;
		this.host.setStatus(status);
		this.post({ kind: "status", status, detail });
		updateStatusBar();
		sessionsView?.refresh();
	}

	async refreshState() {
		const [state, stats, levels] = await Promise.all([
			this.pi.request("get_state"),
			this.pi.request("get_session_stats"),
			this.pi.request("get_available_thinking_levels"),
		]);
		if (state.success) {
			this.isStreaming = !!state.data.isStreaming;
			if (state.data.sessionName !== this.sessionName) {
				this.sessionName = state.data.sessionName;
				this.host.setTitle(this.sessionName);
				sessionsView?.refresh();
			}
			if (!this.forking && state.data.sessionFile && state.data.sessionFile !== this.sessionFile) {
				this.sessionFile = state.data.sessionFile;
				this.onSessionFile?.(this.sessionFile);
				sessionsView?.refresh();
				this.showForkInfo();
			}
			// Saved with the tab, so VS Code can reopen it after a reload.
			this.post({ kind: "persist", state: { sessionFile: this.sessionFile, cwd: this.cwd } });
		}
		this.post({ kind: "state", state: state.data, stats: stats.data, levels: levels.data?.levels || ["off"], cwd: this.cwd });
	}

	async init() {
		// Retry transient model errors automatically; the chat shows "Retrying (n/max)" (as dairycode/pi-agent-sidebar does, MIT).
		this.pi.request("set_auto_retry", { enabled: true });
		const [models, commands] = await Promise.all([this.pi.request("get_available_models"), this.pi.request("get_commands")]);
		this.post({ kind: "models", models: models.data?.models || [] });
		// Only commands registered by a Pi extension count for direct actions (a same-named skill or prompt
		// template would go to the model instead).
		this.commandNames = new Set((commands.data?.commands || []).filter((c) => c.source === "extension").map((c) => c.name));
		this.post({ kind: "commands", commands: commands.data?.commands || [] });
		await this.refreshState();
		if (this.pendingFork) {
			const f = this.pendingFork;
			this.pendingFork = undefined;
			this.post({ kind: "forking", on: true });
			await this.forkAfter(f.index, f.text, f.shown);
		} else if (this.resumeFile) {
			const msgs = await this.pi.request("get_messages");
			if (msgs.success && msgs.data?.messages?.length) this.post({ kind: "history", messages: msgs.data.messages });
			this.showForkInfo();
		}
		if (this.status === "idle") this.post({ kind: "status", status: "idle", detail: "" });
	}

	/** If this session is a fork, say so at the top of the chat, with a link to the original. */
	showForkInfo(at) {
		if (this.quietForkBanner) return;
		const parent = this.sessionFile && readSession(this.sessionFile)?.parent;
		if (parent) this.post({ kind: "forkInfo", parentFile: parent, parentTitle: sessionTitle(parent), at: at ?? this.forkedAt });
	}

	/** Pi's entry for the user's index-th message, checked against its text. */
	/**
	 * Pi's entry for the message the user picked, or why it can't be found. No guessing:
	 * - the on-screen position is trusted only when the screen shows exactly Pi's list of messages
	 *   (same count; after compaction they differ), and the text must still match;
	 * - otherwise the text must be unique in Pi's list;
	 * - a repeated text ("continue") that the position can't settle is refused.
	 */
	findUserEntry(list, index, text, shown) {
		if (shown === list.length && list[index] && list[index].text === text) return { entry: list[index] };
		const same = list.filter((m) => m.text === text);
		if (same.length === 1) return { entry: same[0] };
		if (!same.length) return { why: "Couldn't find that message in Pi's session" };
		return { why: shown === list.length ? "That message no longer matches Pi's record of this chat" : "That message appears more than once and the chat was compacted, so it's unclear which one you meant" };
	}

	/** Redraw the chat from Pi's session (after an edit that didn't happen, say). */
	async redrawFromPi() {
		const msgs = await this.pi.request("get_messages");
		this.post({ kind: "cleared", silent: true });
		this.post({ kind: "history", messages: msgs.data?.messages || [], note: "" });
	}

	/**
	 * Edit a past message in place: Pi forks the session just before that message (the original session file is
	 * left as it was), then the edited text is sent. The chat screen already dropped everything after the message.
	 */
	async editAndResend(index, text, newText, shown) {
		// The screen already dropped the edited message and what followed; if the edit can't happen, put it back.
		const fail = async (why) => {
			await this.redrawFromPi();
			this.post({ kind: "error", text: why, restore: newText });
		};
		if (this.isStreaming) return fail("Wait for Pi to finish (or stop it) before editing.");
		const list = (await this.pi.request("get_fork_messages")).data?.messages || [];
		const found = this.findUserEntry(list, index, text, shown);
		if (!found.entry) return fail(`${found.why}, so nothing was changed.`);
		const entry = found.entry;
		const originalFile = this.sessionFile;
		const base = this.sessionName || titleFrom(list[0]?.text) || "chat";
		const res = await this.pi.request("fork", { entryId: entry.entryId });
		if (!res.success || res.data?.cancelled) return fail(res.error || "Pi couldn't branch the chat, so nothing was changed.");
		this.quietForkBanner = true; // the inline "Edited" note says it; no banner at the top mid-chat
		const name = `${base.replace(/ \(edited\)$/, "")} (edited)`;
		this.titlePending = false;
		this.sessionName = name;
		this.host.setTitle(name);
		await this.pi.request("set_session_name", { name });
		if (originalFile) this.post({ kind: "edited", parentFile: originalFile, parentTitle: base });
		await this.onWebviewMessage({ kind: "prompt", text: newText });
		await this.refreshState();
		sessionsView?.refresh();
	}

	/**
	 * Runs in a tab opened just for a fork. "Fork from here" keeps the chosen exchange: Pi forks at the user's
	 * next message (or clones the whole chat when the chosen one is the last), and the original is left as it was.
	 */
	async forkAfter(index, text, shown) {
		const list = (await this.pi.request("get_fork_messages")).data?.messages || [];
		const found = this.findUserEntry(list, index, text, shown);
		const entry = found.entry;
		const at = list.indexOf(entry);
		const next = at >= 0 ? list[at + 1] : undefined;
		const base = this.sessionName || titleFrom(list[0]?.text) || "chat";
		const res = entry ? (next ? await this.pi.request("fork", { entryId: next.entryId }) : await this.pi.request("clone")) : { success: false, error: found.why };
		if (!res.success || res.data?.cancelled) {
			// This tab was started on the original session to make the fork. Without a fork it must not stay
			// attached (typing here would write into the original alongside its own tab), so close it.
			vscode.window.showWarningMessage(`Fork failed: ${res.error || "Pi didn't make the fork."}`);
			this.host.close?.();
			return;
		}
		const name = `Fork: ${base.replace(/^Fork: /, "")}`;
		this.titlePending = false;
		this.sessionName = name;
		this.host.setTitle(name);
		await this.pi.request("set_session_name", { name });
		this.forkedAt = entry?.text || text;
		const msgs = await this.pi.request("get_messages");
		this.post({ kind: "cleared", silent: true });
		this.post({ kind: "history", messages: msgs.data?.messages || [], note: "" });
		this.forking = false; // Pi is on the new file now; input and findOpen may use this tab
		this.post({ kind: "forking", on: false });
		await this.refreshState(); // picks up the new session file and shows the fork banner
		sessionsView?.refresh();
	}

	onRecord(rec) {
		this.post({ kind: "record", rec });
		switch (rec.type) {
			case "agent_start":
				this.isStreaming = true;
				this.lastError = undefined;
				this.setStatus("working");
				break;
			case "message_update": {
				const t = rec.assistantMessageEvent?.type;
				if (t === "thinking_delta" || t === "thinking_start") this.setStatus("thinking");
				else if (t === "text_delta" || t === "text_start") this.setStatus("responding");
				break;
			}
			case "message_end":
				if (rec.message?.role === "assistant" && rec.message.stopReason === "error") this.lastError = rec.message.errorMessage || "Model error";
				break;
			case "tool_execution_start":
				this.setStatus("tool", rec.toolName);
				break;
			case "tool_execution_end":
				this.setStatus("working");
				break;
			case "auto_retry_start":
				this.setStatus("retrying", rec.errorMessage || "");
				break;
			case "compaction_start":
				this.setStatus("compacting");
				break;
			case "compaction_end":
				if (!this.isStreaming) this.setStatus("idle");
				this.refreshState();
				break;
			case "session_info_changed":
				this.sessionName = rec.name;
				this.host.setTitle(rec.name);
				sessionsView?.refresh();
				break;
			case "agent_settled": {
				this.isStreaming = false;
				this.openDialogs = 0; // questions from the run can no longer be answered once it has settled
				// "Done" means finished and not yet looked at, so a chat that finishes in front of you goes straight to idle.
				const end = rec.aborted ? "stopped" : this.lastError ? "error" : this.host.isActive() ? "idle" : "done";
				this.setStatus(end, this.lastError || "");
				this.refreshState();
				if (!rec.aborted && !this.lastError && vscode.workspace.getConfiguration("piAtlas").get("suggestNext", true)) this.suggestNext();
				if (this.titlePending && !rec.aborted && !this.lastError) {
					this.titlePending = false;
					this.summarizeTitle();
				}
				if (!this.host.isActive()) vscode.window.setStatusBarMessage(`${this.host.name}: ${end}`, 5000);
				break;
			}
			case "extension_ui_request":
				if (DIALOGS.has(rec.method)) {
					this.openDialogs = (this.openDialogs || 0) + 1;
					this.setStatus("question", rec.title || "");
					if (!this.host.isActive()) {
						vscode.window.showInformationMessage(`${this.host.name} has a question: ${rec.title || ""}`, "Show").then((c) => {
							if (c === "Show") this.host.reveal();
						});
					}
				}
				break;
		}
	}

	/** Ask the same model, in a separate one-shot Pi run, for a 3-6 word title from the first exchange. */
	/**
	 * After Pi answers, guess the user's likely next message (one small extra call to the same model, minimal
	 * thinking, no tools, nothing saved). Shown as the message box's grey placeholder; Tab uses it.
	 */
	async suggestNext() {
		const turn = (this.suggestTurn = (this.suggestTurn || 0) + 1);
		const [last, state] = await Promise.all([this.pi.request("get_last_assistant_text"), this.pi.request("get_state")]);
		const reply = (last.data?.text || "").slice(-1500);
		if (!reply.trim()) return;
		const model = state.data?.model;
		const raw = await runOnce({
			cwd: this.cwd,
			cliPath: vscode.workspace.getConfiguration("piAtlas").get("cliPath"),
			provider: model?.provider,
			model: model?.id,
			prompt: "From the chat on stdin, write the user's most likely next message to the assistant, in the user's voice: short (under 12 words), specific to this chat, no quotes. If the assistant asked the user something, answer it. Reply with the message only.",
			input: `User:\n${String(this.lastUserText || "").slice(0, 1500)}\n\nAssistant:\n${reply}`,
		});
		// Drop it if the chat moved on in the meantime (a new prompt or another settle).
		if (this.disposed || turn !== this.suggestTurn || this.isStreaming) return;
		const text = (raw.split("\n").map((l) => l.trim()).filter(Boolean).pop() || "").replace(/^["'“”*\s]+|["'“”*\s]+$/g, "").slice(0, 120);
		// A suggestion must never turn into a shell (`!`) or slash (`/`) command when the user takes it with Tab.
		const safe = text.replace(/^[\s!/]+/, "");
		if (safe) this.post({ kind: "suggestion", text: safe });
	}

	/** Rename this chat (from the tab's right-click menu or the pencil in the chat's top bar). Saved in Pi. */
	async rename() {
		if (this.forking) return vscode.window.showWarningMessage("This fork is still being set up; rename it in a moment.");
		const name = (await vscode.window.showInputBox({ prompt: "Rename this Pi chat", value: this.sessionName || "" }))?.trim();
		if (!name || this.disposed) return;
		await this.pi.request("set_session_name", { name });
		this.sessionName = name;
		this.titlePending = false; // a summary title must not overwrite it
		this.host.setTitle(name);
		sessionsView?.refresh();
	}

	async summarizeTitle() {
		const [last, state] = await Promise.all([this.pi.request("get_last_assistant_text"), this.pi.request("get_state")]);
		const reply = (last.data?.text || "").slice(0, 1500);
		const model = state.data?.model;
		const transcript = `User:\n${String(this.firstPrompt || "").slice(0, 1500)}\n\nAssistant:\n${reply}`;
		const raw = await runOnce({
			cwd: this.cwd,
			cliPath: vscode.workspace.getConfiguration("piAtlas").get("cliPath"),
			provider: model?.provider,
			model: model?.id,
			prompt: "Write a title of 3 to 6 words for the chat on stdin, like a good email subject: what it is about, not how it starts. Plain words, no quotes, no ending period. Reply with the title only.",
			input: transcript,
		});
		let title = raw.split("\n").map((l) => l.trim()).filter(Boolean).pop() || "";
		title = title.replace(/^["'*#\s]+|["'*.\s]+$/g, "").slice(0, 60);
		// Keep a name the user set in the meantime.
		if (!title || this.disposed || this.sessionName !== this.provisionalTitle) return;
		this.sessionName = title;
		this.host.setTitle(title);
		await this.pi.request("set_session_name", { name: title });
		sessionsView?.refresh();
	}

	async attachFiles() {
		const uris = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: "Attach to Pi", defaultUri: vscode.Uri.file(this.cwd) });
		if (!uris) return;
		const files = [];
		for (const uri of uris) {
			const p = uri.fsPath;
			const mime = IMAGE_TYPES[path.extname(p).toLowerCase()];
			if (mime) {
				try {
					files.push({ name: path.basename(p), path: p, image: { type: "image", data: fs.readFileSync(p).toString("base64"), mimeType: mime } });
					continue;
				} catch {}
			}
			files.push({ name: path.basename(p), path: p });
		}
		this.post({ kind: "attached", files });
	}

	async newSession() {
		this.suggestTurn = (this.suggestTurn || 0) + 1; // a suggestion still on its way belongs to the old chat
		const res = await this.pi.request("new_session");
		if (res.success && !res.data?.cancelled) {
			this.sessionName = undefined;
			this.host.setTitle(undefined);
			this.post({ kind: "cleared" });
			this.setStatus("idle");
			this.refreshState();
		}
	}

	async onWebviewMessage(m) {
		// While a fork tab is still being set up, only harmless messages get through (see `forking`).
		if (this.forking && !["ready", "copy", "openText", "openFile", "openSession"].includes(m.kind)) {
			this.post({ kind: "error", text: "Still setting up the fork; try again in a moment.", restore: m.kind === "prompt" ? m.text : undefined });
			return;
		}
		switch (m.kind) {
			case "ready":
				await this.init();
				break;
			case "prompt": {
				let text = m.text || "";
				const paths = (m.files || []).filter((f) => !f.image).map((f) => f.path);
				if (paths.length) text += `\n\nAttached files (read them as needed):\n${paths.map((p) => `- ${p}`).join("\n")}`;
				const images = (m.files || []).filter((f) => f.image).map((f) => f.image).concat(m.pastedImages || []);
				const params = { message: text };
				if (images.length) params.images = images;
				if (this.isStreaming) params.streamingBehavior = m.followUp ? "followUp" : "steer";
				const res = await this.pi.request("prompt", params);
				if (res.success && m.text) this.lastUserText = m.text;
				if (res.success) this.post({ kind: "suggestion", text: "" }); // an old suggestion no longer fits
				if (res.success && !this.sessionName && m.text && !m.text.startsWith("/")) {
					// A first-words name right away (saved in Pi, so `pi --resume` shows it too);
					// a summary title replaces it once Pi has answered.
					this.sessionName = titleFrom(m.text);
					this.provisionalTitle = this.sessionName;
					this.firstPrompt = m.text;
					this.titlePending = vscode.workspace.getConfiguration("piAtlas").get("autoTitle", true);
					this.host.setTitle(this.sessionName);
					this.pi.request("set_session_name", { name: this.sessionName });
				}
				if (!res.success) this.post({ kind: "error", text: res.error || "Prompt rejected", restore: m.text });
				else if (res.data?.disposition === "handled") {
					this.suggestTurn = (this.suggestTurn || 0) + 1;
					this.refreshState();
				}
				break;
			}
			case "bash": {
				// `!cmd` / `!!cmd` in the message box: Pi's own user shell command. Output streams as
				// bash_execution_update events tagged with this id; `!` shares the output with the model on the
				// next prompt, `!!` keeps it out (excludeFromContext), as in Pi's terminal UI.
				const id = this.pi.newId();
				this.bashRunning = (this.bashRunning || 0) + 1;
				this.post({ kind: "bashStart", id, command: m.command, excluded: !!m.excluded });
				const res = await this.pi.request("bash", { command: m.command, excludeFromContext: !!m.excluded }, id);
				this.bashRunning--;
				this.post({ kind: "bashEnd", id, ok: res.success, error: res.error, ...(res.data || {}) });
				this.refreshState();
				break;
			}
			case "abort": {
				if (this.bashRunning) await this.pi.request("abort_bash");
				// Pi's docs: clear the queue first, or abort carries on with queued messages. Give the text back.
				const q = await this.pi.request("clear_queue");
				const queued = [...(q.data?.steering || []), ...(q.data?.followUp || [])];
				await this.pi.request("abort");
				if (queued.length) this.post({ kind: "restore", text: queued.join("\n\n") });
				break;
			}
			case "abortBash":
				// Stop only a `!` command typed in the message box; Pi's run (if any) carries on.
				await this.pi.request("abort_bash");
				break;
			case "sendNow": {
				// A message is waiting for the current step to finish: stop the step and send the message now.
				const q = await this.pi.request("clear_queue");
				const queued = [...(q.data?.steering || []), ...(q.data?.followUp || [])];
				if (this.bashRunning) await this.pi.request("abort_bash");
				await this.pi.request("abort");
				if (queued.length) await this.onWebviewMessage({ kind: "prompt", text: queued.join("\n\n") });
				break;
			}
			case "cancelJobs": {
				// Job ids end up in a command or prompt, so accept only the shape the subagent extension makes (a UUID).
				const ids = (m.jobIds || []).filter((x) => typeof x === "string" && /^[0-9a-f-]{8,64}$/i.test(x));
				if (!ids.length) break;
				if (this.commandNames?.has("subagent-cancel")) {
					// Direct: the add-on's own command runs at once (no model turn, nothing added to the chat) and
					// reports back as a notification, which updates the row to Cancelled or "Couldn't cancel".
					for (const id of ids) {
						const res = await this.pi.request("prompt", { message: `/subagent-cancel ${id}` });
						if (!res.success) this.post({ kind: "cancelFailed", id, why: res.error || "the cancel command was rejected" });
					}
					break;
				}
				// Fallback: only Pi's model can call the subagent_cancel tool, so ask it in the chat. The row says
				// "Cancelling…" until that tool's result confirms the job stopped.
				const text = `Cancel ${ids.length === 1 ? "this background sub-agent" : "these background sub-agents"} now with subagent_cancel, then reply in one line: ${ids.join(", ")}`;
				await this.onWebviewMessage({ kind: "prompt", text, followUp: false });
				break;
			}
			case "unqueue": {
				// Take waiting messages back out of Pi's queue and into the message box.
				const q = await this.pi.request("clear_queue");
				const queued = [...(q.data?.steering || []), ...(q.data?.followUp || [])];
				if (queued.length) this.post({ kind: "restore", text: queued.join("\n\n") });
				break;
			}
			case "openText": {
				// "Open" on a tool call: its full input or output in an editor tab beside the chat.
				const doc = await vscode.workspace.openTextDocument({ content: String(m.text || ""), language: m.language || "plaintext" });
				await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: false });
				break;
			}
			case "rename":
				await this.rename();
				break;
			case "copy":
				await vscode.env.clipboard.writeText(String(m.text || ""));
				vscode.window.setStatusBarMessage("Copied", 1500);
				break;
			case "compact":
				this.setStatus("compacting");
				await this.pi.request("compact");
				this.refreshState();
				break;
			case "setModel": {
				const res = await this.pi.request("set_model", { provider: m.provider, modelId: m.modelId });
				if (!res.success) this.post({ kind: "error", text: res.error || "Could not switch model" });
				this.refreshState();
				break;
			}
			case "setThinking":
				await this.pi.request("set_thinking_level", { level: m.level });
				this.refreshState();
				break;
			case "uiResponse":
				this.pi.write({ type: "extension_ui_response", id: m.id, ...m.payload });
				// Stay on "needs you" while another question is still waiting.
				this.openDialogs = Math.max(0, (this.openDialogs || 0) - 1);
				if (this.status === "question" && !this.openDialogs) this.setStatus(this.isStreaming ? "working" : "idle");
				break;
			case "dialogExpired":
				// Pi answered the question itself when its timeout ran out; the card is gone from the screen.
				this.openDialogs = Math.max(0, (this.openDialogs || 0) - 1);
				if (this.status === "question" && !this.openDialogs) this.setStatus(this.isStreaming ? "working" : "idle");
				break;
			case "attach":
				await this.attachFiles();
				break;
			case "newChat":
				openTab(this.context);
				break;
			case "restartPi":
				// After "Pi stopped": start a fresh Pi on this chat's session and redraw it.
				if (this.pi && !this.pi.exited) break;
				this.resumeFile = this.sessionFile && fs.existsSync(this.sessionFile) ? this.sessionFile : undefined;
				this.isStreaming = false;
				this.openDialogs = 0;
				this.suggestTurn = (this.suggestTurn || 0) + 1;
				this.startPi();
				this.setStatus("idle");
				this.post({ kind: "cleared", silent: true });
				await this.init();
				break;
			case "newSession":
				await this.newSession();
				break;
			case "export": {
				// Pi renders the session as a standalone HTML page, written only where the user chose. No retry to
				// Pi's default location: that could leave a full transcript in the project folder unasked. The save
				// dialog starts in the home folder, not the project, so an export isn't committed by accident.
				const base = (this.sessionName || "pi-chat").replace(/[\\/:*?"<>|]+/g, "").slice(0, 60) || "pi-chat";
				const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(os.homedir(), `${base}.html`)), filters: { HTML: ["html"] } });
				if (!target) break;
				const res = await this.pi.request("export_html", { outputPath: target.fsPath });
				if (!res.success) {
					this.post({ kind: "error", text: `Export failed: ${res.error || "Pi couldn't write the file"}. Nothing was saved.` });
					break;
				}
				const pick = await vscode.window.showInformationMessage(`Exported to ${path.basename(target.fsPath)}`, "Open in browser");
				if (pick) vscode.env.openExternal(target);
				break;
			}
			case "setAutoCompaction":
				await this.pi.request("set_auto_compaction", { enabled: !!m.enabled });
				this.refreshState();
				break;
			case "editResend":
				await this.editAndResend(m.index, m.text, m.newText, m.shown);
				break;
			case "forkFrom":
				if (this.isStreaming) {
					this.post({ kind: "error", text: "Wait for Pi to finish (or stop it) before forking." });
					break;
				}
				if (!this.sessionFile || !fs.existsSync(this.sessionFile)) {
					this.post({ kind: "error", text: "This chat isn't saved yet, so there's nothing to fork." });
					break;
				}
				{
					// The fork opens in a tab behind this one; a line under the message links to it.
					const forkTab = openTab(this.context, undefined, { sessionFile: this.sessionFile, cwd: this.cwd, forkAt: { index: m.index, text: m.text, shown: m.shown } }, { background: true });
					this.post({ kind: "forked", index: m.index });
					this.forkTabs = this.forkTabs || {};
					this.forkTabs[m.index] = forkTab;
				}
				break;
			case "showFork":
				{
					const ft = this.forkTabs?.[m.index];
					if (ft && !ft.disposed) {
						try { ft.host.reveal(); } catch {}
					} else this.post({ kind: "error", text: "That fork's tab was closed. Open it from the sidebar." });
				}
				break;
			case "openSession":
				if (isSessionFile(m.file) && fs.existsSync(m.file)) vscode.commands.executeCommand("piAtlas.openSession", m.file);
				else this.post({ kind: "error", text: "That chat isn't in Pi's sessions folder, so it wasn't opened." });
				break;
			case "openFile":
				{
					// File links come from model output: open local files only (no network paths), and only ones that exist.
					// Check the RESOLVED path: "/\server\share" passes a naive prefix test but resolves to \\server\share.
					const p = typeof m.path === "string" ? m.path : "";
					const full = path.resolve(path.isAbsolute(p) ? p : path.join(this.cwd, p));
					if (!p || /^[\\/]{2}/.test(full) || /^[\\/]{2}/.test(p) || !fs.existsSync(full)) {
						this.post({ kind: "error", text: `Not opened: ${p ? "file not found or not a local path" : "no path"}.` });
						break;
					}
					vscode.commands.executeCommand("vscode.open", vscode.Uri.file(full));
				}
				break;
		}
	}

	html() {
		const w = this.host.webview;
		const nonce = crypto.randomBytes(16).toString("base64");
		const uri = (...p) => w.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", ...p));
		return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource}; font-src ${w.cspSource}; img-src ${w.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri("codicons", "codicon.css")}">
<link rel="stylesheet" href="${uri("chat.css")}">
<title>Pi</title></head>
<body class="${this.host.kind}">
<header id="top">
  <div id="status" class="status starting"><span class="dot"></span><span id="status-text">Starting Pi…</span></div>
  <div class="spacer"></div>
  <button class="icon" id="btn-rename" title="Rename this chat"><i class="codicon codicon-edit"></i></button>
  <button class="icon" id="btn-export" title="Export this chat as an HTML page"><i class="codicon codicon-export"></i></button>
  <button class="icon" id="btn-compact" title="Compact the context"><i class="codicon codicon-fold"></i></button>
  <button class="icon" id="btn-clear" title="Start over: clear this chat and begin a new Pi session"><i class="codicon codicon-clear-all"></i></button>
  <button class="icon" id="btn-new" title="New chat in another tab (Ctrl+Alt+N); this one stays"><i class="codicon codicon-add"></i></button>
</header>
<button id="jump" title="Jump to the latest output"><i class="codicon codicon-arrow-down"></i> Latest</button>
<main id="log"><div id="empty"><div class="pi-mark">π</div><div>Pi in <code id="cwd"></code></div><div class="sub">Type a message, or <kbd>/</kbd> for commands and skills.</div></div></main>
<div id="activity" hidden></div>
<div id="queue" hidden></div>
<div id="dialog"></div>
<footer id="composer">
  <div id="slash"></div>
  <div id="box">
    <div id="attachments"></div>
    <textarea id="input" rows="1" placeholder="Ask Pi anything · / for commands · ! to run a command"></textarea>
    <div id="toolbar">
      <button class="icon" id="btn-attach" title="Attach files or images"><i class="codicon codicon-attach"></i></button>
      <button class="pick" id="model-pick" title="Choose a model"><span id="model-name">Model</span><i class="codicon codicon-chevron-up"></i></button>
      <div class="effort" id="effort" title="Thinking effort"><span class="segs"></span><span class="elabel"></span></div>
      <div class="spacer"></div>
      <span id="hint"></span>
      <span id="cost" title="Session cost"></span>
      <div id="ctx" title="Context window used"><div id="ring"></div><span id="ctx-text"></span></div>
      <button class="send" id="btn-send" title="Send (Enter)"><i class="codicon codicon-arrow-up"></i></button>
      <button class="send stop" id="btn-stop" title="Stop (Esc)" hidden><i class="codicon codicon-debug-stop"></i></button>
    </div>
  </div>
  <div id="keys">Enter to send · Shift+Enter for a new line · while Pi works, Enter steers and Alt+Enter queues</div>
</footer>
<script nonce="${nonce}" src="${uri("chat.js")}"></script>
</body></html>`;
	}

	dispose() {
		this.disposed = true;
		sessions.delete(this);
		this.pi.dispose();
		updateStatusBar();
		sessionsView?.refresh();
	}
}

/**
 * Where a new chat tab goes: the editor group that already holds Pi chats, else the one holding
 * Claude Code tabs, else the active group. Keeps chats together instead of splitting off to the right.
 */
function chatColumn() {
	const groups = vscode.window.tabGroups.all;
	const has = (re) => groups.find((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputWebview && re.test(t.input.viewType)));
	const g = has(/piAtlas\.chat/) || has(/claude/i) || vscode.window.tabGroups.activeTabGroup;
	return g?.viewColumn ?? vscode.ViewColumn.One;
}

function openTab(context, existingPanel, saved, opts = {}) {
	const name = `Pi ${++tabCounter}`;
	const show = opts.background ? { viewColumn: chatColumn(), preserveFocus: true } : chatColumn();
	const panel = existingPanel || vscode.window.createWebviewPanel("piAtlas.chat", name, show, { enableScripts: true, retainContextWhenHidden: true });
	panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "pi.svg");
	const session = new ChatSession(context, panelHost(panel, name), { sessionFile: saved?.sessionFile, cwd: saved?.cwd, forkAt: saved?.forkAt });
	panel.onDidDispose(() => session.dispose());
	// "Done" means finished and not yet looked at; viewing the tab clears it.
	panel.onDidChangeViewState(() => {
		if (panel.active && session.status === "done") session.setStatus("idle");
		sessionsView?.refresh(); // the list highlights the active tab's session
	});
	if (!opts.background) panel.reveal();
	return session;
}

function findOpen(file) {
	// A fork tab still setting up runs on the original file: count it as open on that file too.
	return [...sessions].find((s) => (s.sessionFile && norm(s.sessionFile) === norm(file)) || (s.forking && s.resumeFile && norm(s.resumeFile) === norm(file)));
}

async function renameSession(item) {
	if (!item?.sessionFile || !isSessionFile(item.sessionFile)) return;
	const name = await vscode.window.showInputBox({ prompt: "Rename this Pi session", value: typeof item.label === "string" ? item.label : "" });
	if (!name) return;
	const open = findOpen(item.sessionFile);
	if (open) {
		await open.pi.request("set_session_name", { name });
		open.sessionName = name;
		open.host.setTitle(name);
	} else {
		// Not open: start Pi on the session just long enough to rename it, the way Pi itself records names.
		const cfg = vscode.workspace.getConfiguration("piAtlas");
		const savedCwd = readSession(item.sessionFile)?.cwd;
		const pi = new PiProcess({ cwd: savedCwd && fs.existsSync(savedCwd) ? savedCwd : workspaceCwd(), cliPath: cfg.get("cliPath"), extraArgs: ["--session", item.sessionFile] });
		await pi.request("set_session_name", { name });
		pi.dispose();
	}
	sessionsView.refresh();
}

async function trashSession(item) {
	if (!item?.sessionFile || !isSessionFile(item.sessionFile)) return;
	const label = typeof item.label === "string" ? item.label : path.basename(item.sessionFile);
	const open = findOpen(item.sessionFile);
	if (open) {
		open.host.reveal();
		vscode.window.showWarningMessage("That chat is open in a tab. Close the tab first, then move it to the Recycle Bin.");
		return;
	}
	const ok = await vscode.window.showWarningMessage(`Move the Pi session "${label}" to the Recycle Bin?`, { modal: true, detail: "You can restore it from the Recycle Bin." }, "Move to Recycle Bin");
	if (ok !== "Move to Recycle Bin") return;
	await vscode.workspace.fs.delete(vscode.Uri.file(item.sessionFile), { useTrash: true });
	sessionsView.refresh();
}

function activate(context) {
	statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	statusItem.command = "piAtlas.newChat";
	updateStatusBar();
	statusItem.show();
	sessionsView = new SessionsView(context, openSessionStates);
	context.subscriptions.push(
		statusItem,
		sessionsView,
		vscode.window.registerWebviewViewProvider("piAtlas.sessions", sessionsView),
		// Reopen chat tabs after a reload, resuming each one's Pi session.
		vscode.window.registerWebviewPanelSerializer("piAtlas.chat", {
			async deserializeWebviewPanel(panel, state) {
				// The saved state names a session file; reopen it only if it is inside Pi's sessions folder.
				const saved = state && isSessionFile(state.sessionFile) ? { sessionFile: state.sessionFile, cwd: state.cwd } : undefined;
				openTab(context, panel, saved);
			},
		}),
		vscode.commands.registerCommand("piAtlas.newChat", () => openTab(context)),
		vscode.commands.registerCommand("piAtlas.openSession", (file, cwd) => {
			if (!isSessionFile(file)) return vscode.window.showWarningMessage("Pi Atlas only opens chats from Pi's sessions folder.");
			const open = findOpen(file);
			if (open) open.host.reveal();
			else openTab(context, undefined, { sessionFile: file, cwd });
		}),
		vscode.commands.registerCommand("piAtlas.renameSession", renameSession),
		// Right-click a chat tab → Rename.
		vscode.commands.registerCommand("piAtlas.renameChat", async () => {
			const s = [...sessions].find((x) => x.host.kind === "tab" && x.host.isActive());
			if (!s) return vscode.window.showWarningMessage("Click into a Pi chat tab first.");
			await s.rename();
		}),
		vscode.commands.registerCommand("piAtlas.trashSession", trashSession),
		vscode.commands.registerCommand("piAtlas.refreshSessions", () => sessionsView.refresh()),
		vscode.commands.registerCommand("piAtlas.attachFile", () => {
			const active = [...sessions].find((s) => s.host.isActive());
			if (active) active.attachFiles();
			else vscode.window.showWarningMessage("Open a Pi chat first.");
		}),
	);
}

/** On reload or quit, stop every Pi now: a run left going would keep writing while the restored tab starts a new Pi. */
function deactivate() {
	return Promise.all([...sessions].map((s) => s.pi.shutdownNow()));
}

module.exports = { activate, deactivate };
