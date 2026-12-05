// Webview side of a Pi chat tab. Renders Pi's RPC event stream; sends commands back to the extension.
(function () {
	"use strict";
	const vscode = acquireVsCodeApi();
	const $ = (id) => document.getElementById(id);

	const log = $("log"), input = $("input"), dialog = $("dialog"), slash = $("slash");
	let models = [], commands = [], currentModelKey = "", busy = false;
	let termBusy = 0; // `!` commands still running (they can be stopped even while Pi itself is idle)
	let replaying = false; // true while a saved conversation is being redrawn
	let attachments = []; // {name, path, image?}
	let pasted = []; // image content blocks from paste
	const extStatuses = {};
	let assistantEl = null; // current assistant message container
	let blocks = {}; // contentIndex -> {el, type, text}
	const toolCards = {}; // toolCallId -> card element
	let toolGroup = null; // the open fold of consecutive tool calls, closed when Pi writes text or the user speaks

	// ---------- markdown (small, escapes everything first) ----------
	const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	function inline(s) {
		const codes = [];
		s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
		s = esc(s)
			.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
			.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
			.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
		return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[+i])}</code>`);
	}
	function md(src) {
		const out = [];
		const parts = String(src || "").split(/^```/m);
		parts.forEach((part, i) => {
			if (i % 2 === 1) {
				const nl = part.indexOf("\n");
				const lang = nl >= 0 ? part.slice(0, nl).trim() : "";
				const code = nl >= 0 ? part.slice(nl + 1) : part;
				out.push(`<pre><code data-lang="${esc(lang)}">${esc(code.replace(/\n$/, ""))}</code></pre>`);
				return;
			}
			const lines = part.split("\n");
			let para = [], list = null, table = null;
			const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join(" "))}</p>`); para = []; } };
			const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.map((x) => `<li>${inline(x)}</li>`).join("")}</${list.tag}>`); list = null; } };
			const flushTable = () => {
				if (!table) return;
				const rows = table.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r)).map((r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim())));
				const [head, ...body] = rows;
				if (!head) { table = null; return; } // a lone |---| line: nothing to draw (and no crash)
				out.push(`<table><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
				table = null;
			};
			for (const line of lines) {
				let m;
				if (/^\s*\|.*\|\s*$/.test(line)) { flushPara(); flushList(); (table = table || []).push(line); continue; }
				flushTable();
				if (!line.trim()) { flushPara(); flushList(); continue; }
				if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flushPara(); flushList(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); continue; }
				if ((m = line.match(/^\s*[-*]\s+(.*)$/))) { flushPara(); if (!list || list.tag !== "ul") { flushList(); list = { tag: "ul", items: [] }; } list.items.push(m[1]); continue; }
				if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { flushPara(); if (!list || list.tag !== "ol") { flushList(); list = { tag: "ol", items: [] }; } list.items.push(m[1]); continue; }
				if ((m = line.match(/^>\s?(.*)$/))) { flushPara(); flushList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); continue; }
				if (list && /^\s{2,}\S/.test(line)) { list.items[list.items.length - 1] += " " + line.trim(); continue; }
				flushList();
				para.push(line);
			}
			flushPara(); flushList(); flushTable();
		});
		return out.join("");
	}

	// ---------- helpers ----------
	function el(tag, cls, html) {
		const e = document.createElement(tag);
		if (cls) e.className = cls;
		if (html !== undefined) e.innerHTML = html;
		return e;
	}
	// ---------- following new output ----------
	// "follow" is on unless the user scrolls up. While on, any growth of the chat (new text, a tool card, an
	// expanded diff) keeps the bottom in view; a "Jump to latest" button appears while it's off and more arrives.
	// (The old check ran after each change, and with smooth scrolling it often decided the reader had left.)
	let follow = true, lastAutoTop = -1;
	const nearBottom = (px = 40) => log.scrollHeight - log.scrollTop - log.clientHeight < px;
	function toBottom() {
		log.scrollTop = log.scrollHeight;
		lastAutoTop = log.scrollTop; // where we put it; any other position came from the user
		$("jump")?.classList.remove("show");
	}
	function keepUp() {
		if (follow) toBottom();
		else $("jump")?.classList.add("show");
	}
	log.addEventListener("scroll", () => {
		// Ours if it's exactly where toBottom() left it; otherwise the user moved (scrollbar drag, PageUp, keys).
		if (Math.abs(log.scrollTop - lastAutoTop) < 2) return;
		follow = nearBottom();
		if (follow) $("jump")?.classList.remove("show");
	});
	log.addEventListener("wheel", (e) => {
		// Scrolling inside a tool's output box or a diff doesn't mean leaving the bottom of the chat.
		if (e.target.closest && e.target.closest("pre, .chdiff, .atail")) return;
		if (e.deltaY < 0) follow = false;
	}, { passive: true });
	new MutationObserver(() => keepUp()).observe(log, { childList: true, subtree: true, characterData: true });
	new ResizeObserver(() => { if (follow) toBottom(); }).observe(log);
	function append(node) {
		$("empty")?.remove();
		log.appendChild(node);
	}
	function scrollIfNear() { keepUp(); }
	$("jump").onclick = () => { follow = true; toBottom(); };
	function textOf(content) {
		if (typeof content === "string") return content;
		return (content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
	}
	function fmtTokens(n) { return n >= 1000 ? `${Math.round(n / 1000)}K` : String(n); }
	function argSummary(name, args) {
		if (!args) return "";
		// Sub-agent tools (the subagent extension): name the agent(s) and the task, not raw JSON.
		const short = (t) => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > 70 ? t.slice(0, 67) + "…" : t; };
		if (name === "subagent") {
			if (Array.isArray(args.tasks)) return `${args.tasks.length} in parallel: ${[...new Set(args.tasks.map((t) => t.agent))].join(", ")}`;
			if (Array.isArray(args.chain)) return `chain of ${args.chain.length}: ${args.chain.map((t) => t.agent).join(" → ")}`;
			return `${args.agent || "agent"}: ${short(args.task)}`;
		}
		if (name === "subagent_start") return `${args.agent || "agent"}: ${short(args.task)}`;
		if (name === "subagent_result" || name === "subagent_cancel") return `job ${String(args.jobId || "").slice(0, 8)}${args.wait ? " (waiting for it)" : ""}`;
		if (args.command) return args.command;
		if (args.path) return args.path + (args.offset > 1 ? ` from line ${args.offset}` : "");
		if (args.pattern) return args.pattern + (args.path ? ` in ${args.path}` : "");
		const s = JSON.stringify(args);
		return s.length > 120 ? s.slice(0, 117) + "…" : s;
	}

	// ---------- status ----------
	const LABEL = { starting: "Starting Pi…", idle: "Ready", working: "Working…", thinking: "Thinking…", responding: "Writing…", tool: "Running", retrying: "Retrying…", compacting: "Compacting…", question: "Needs your answer", done: "Done", stopped: "Stopped", error: "Error", exited: "Pi stopped" };
	function setStatus(status, detail) {
		const s = $("status");
		s.className = "status " + status;
		let t = LABEL[status] || status;
		if (status === "tool") t = `Running ${detail || "tool"}…`;
		else if (detail && ["error", "exited", "retrying", "question"].includes(status)) t += `: ${detail}`;
		$("status-text").textContent = t;
		busy = ["working", "thinking", "responding", "tool", "retrying", "compacting", "question"].includes(status);
		$("btn-stop").hidden = !busy && !termBusy;
		$("btn-send").title = busy ? "Steer: send now, Pi reads it after the current step (Enter)" : "Send (Enter)";
		currentStatus = status;
		updatePlaceholder();
	}

	// ---------- the message box's grey hint: what you can do right now ----------
	// Working: how to steer or queue. A question open: answer it. Done: a suggested next message (Tab uses it).
	// Empty chat: the basics. Pi stopped: point at Restart.
	let currentStatus = "starting", suggestion = "";
	function updatePlaceholder() {
		const hasChat = !!log.querySelector(".msg");
		let text;
		if (currentStatus === "exited") text = "Pi stopped. Use Restart in the note above";
		else if (currentStatus === "question") text = "Answer Pi's question above, or type to steer";
		else if (busy) text = "Pi is working… type to steer it, or Alt+Enter to queue for after";
		else if (suggestion) text = `${suggestion}   (Tab to use)`;
		else if (!hasChat) text = "Ask Pi anything · / for commands · ! to run a command";
		else text = "Reply to Pi…";
		input.placeholder = text;
		input.classList.toggle("suggesting", !!suggestion && !busy && currentStatus !== "exited");
	}

	// ---------- rendering Pi events ----------
	function userMessage(msg) {
		const box = el("div", "msg user");
		closeGroup();
		const text = textOf(msg.content);
		box.appendChild(el("div", "body", md(text)));
		// Hover actions: Edit changes this message in place and continues from it; Fork copies the chat up to and
		// including this exchange into a background tab. Both use Pi's fork, so the original is always kept.
		const index = log.querySelectorAll(".msg.user").length;
		box.dataset.index = String(index);
		const acts = el("div", "uacts");
		const edit = el("button", "icon", '<i class="codicon codicon-edit"></i>');
		edit.title = "Edit this message and continue from it (the original chat is kept in the sidebar)";
		edit.onclick = () => { if (busy) return notBusyNote("edit"); editInPlace(box, index, text); };
		const fork = el("button", "icon", '<i class="codicon codicon-repo-forked"></i>');
		fork.title = "Fork: copy this chat up to here into a new tab (this chat stays as it is)";
		fork.onclick = () => { if (busy) return notBusyNote("fork"); vscode.postMessage({ kind: "forkFrom", index, text, shown: log.querySelectorAll(".msg.user").length }); };
		const copy = el("button", "icon", '<i class="codicon codicon-copy"></i>');
		copy.title = "Copy this prompt";
		copy.onclick = () => copyText(text, copy);
		acts.append(copy, edit, fork);
		box.appendChild(acts);
		const imgs = Array.isArray(msg.content) ? msg.content.filter((c) => c.type === "image") : [];
		for (const im of imgs) {
			const img = el("img", "thumb");
			img.src = `data:${im.mimeType};base64,${im.data}`;
			box.appendChild(img);
		}
		append(box);
	}
	// Turn a sent message into an editor right where it is. Enter sends the new version: everything after the
	// message drops away and Pi answers the edited text. Esc or Cancel puts it back as it was.
	function editInPlace(box, index, text) {
		if (box.classList.contains("editing")) return;
		box.classList.add("editing");
		const body = box.querySelector(".body");
		const saved = body.innerHTML;
		const ta = el("textarea", "einput");
		ta.value = text;
		const row = el("div", "erow");
		const hint = el("span", "ehint", "Enter to send · Esc to cancel · the original chat stays in the sidebar");
		const cancel = el("button", "", "Cancel");
		const save = el("button", "primary", "Send");
		row.append(hint, cancel, save);
		body.innerHTML = "";
		body.append(ta, row);
		const fit = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 320) + "px"; };
		const stop = () => { box.classList.remove("editing"); body.innerHTML = saved; };
		const submit = () => {
			const newText = ta.value.trim();
			if (!newText || busy) return;
			if (newText === text.trim()) return stop();
			// How many of your messages the screen showed, counted before the rewind: the host trusts the
			// position only when this equals Pi's own count.
			const shown = log.querySelectorAll(".msg.user").length;
			// Rewind the screen: drop this message and everything after it; Pi redraws the new turn as it streams.
			while (box.nextSibling) box.nextSibling.remove();
			const note = el("div", "note center edited", '<i class="codicon codicon-edit"></i> Edited from here');
			box.replaceWith(note);
			assistantEl = null;
			closeGroup();
			vscode.postMessage({ kind: "editResend", index, text, newText, shown });
		};
		cancel.onclick = stop;
		save.onclick = submit;
		ta.onkeydown = (e) => {
			if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
			if (e.key === "Escape") { e.preventDefault(); stop(); }
		};
		ta.oninput = fit;
		setTimeout(() => { fit(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 0);
	}
	// Consecutive tool calls (and the thinking between them) fold into one line: "✓ 3 tools · bash, read".
	function ensureGroup() {
		if (toolGroup) return toolGroup;
		const d = el("details", "toolgroup running");
		d.appendChild(el("summary", "", `<span class="gstate"></span><span class="glabel"></span>`));
		d.appendChild(el("div", "gbody"));
		toolGroup = d;
		(assistantEl || log).appendChild(d);
		// Edits surface below the fold as a short "Changed" list, one line per file; click a file for its diff.
		// Reads and commands stay folded, so the chat stays readable.
		const changes = el("div", "changes");
		changes.hidden = true;
		d.after(changes);
		d.changes = changes;
		d.files = new Map(); // path -> {adds, dels, diffs: []}
		return d;
	}
	function addChange(g, path, adds, dels, diff) {
		if (!g || !g.changes || !path) return;
		const f = g.files.get(path) || { adds: 0, dels: 0, diffs: [] };
		f.adds += adds;
		f.dels += dels;
		if (diff) f.diffs.push(diff);
		g.files.set(path, f);
		const box = g.changes;
		box.hidden = false;
		box.innerHTML = "";
		box.appendChild(el("div", "chead", `Changed ${g.files.size} file${g.files.size === 1 ? "" : "s"}`));
		for (const [p, info] of g.files) {
			const row = el("details", "chfile");
			const sum = el("summary");
			sum.innerHTML = `<i class="codicon codicon-edit"></i><span class="chpath"></span> <span class="dstat"><span class="add">+${info.adds}</span> <span class="del">−${info.dels}</span></span>`;
			sum.querySelector(".chpath").textContent = p;
			row.appendChild(sum);
			const body = el("div", "chdiff");
			row.addEventListener("toggle", () => {
				if (row.open && !body.childElementCount) {
					body.innerHTML = info.diffs.length ? info.diffs.map(renderDiff).join('<div class="dl hunk">…</div>') : '<div class="dl ctx">Whole file written (no diff from Pi). Use the file button to open it.</div>';
				}
			});
			const open = el("button", "icon chopen", '<i class="codicon codicon-go-to-file"></i>');
			open.title = "Open the file";
			open.onclick = (e) => { e.preventDefault(); e.stopPropagation(); vscode.postMessage({ kind: "openFile", path: p }); };
			sum.appendChild(open);
			row.appendChild(body);
			box.appendChild(row);
		}
	}
	function refreshGroup(g) {
		if (!g) return;
		const cards = [...g.querySelectorAll("details.tool")];
		const running = cards.filter((c) => c.classList.contains("running"));
		const failed = cards.filter((c) => c.classList.contains("failed")).length;
		const names = [...new Set(cards.map((c) => c.dataset.name))].join(", ");
		g.classList.toggle("running", running.length > 0);
		g.classList.toggle("failed", !running.length && failed > 0);
		g.classList.toggle("ok", !running.length && !failed);
		let label;
		if (running.length) {
			const c = running[running.length - 1];
			label = `Running ${c.dataset.name}${c.dataset.args ? ": " + c.dataset.args : ""}…`;
		} else {
			label = `${cards.length} tool${cards.length === 1 ? "" : "s"} · ${names}${failed ? ` · ${failed} failed` : ""}`;
		}
		g.querySelector(".glabel").textContent = label;
	}
	function closeGroup() { toolGroup = null; }
	function renderDiff(diff) {
		const MAX = 400;
		const lines = diff.replace(/\n$/, "").split("\n");
		const rows = lines.slice(0, MAX).map((l) => {
			const kind = l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : "ctx";
			return `<div class="dl ${kind}">${esc(l) || "&nbsp;"}</div>`;
		});
		if (lines.length > MAX) rows.push(`<div class="dl ctx">… ${lines.length - MAX} more lines</div>`);
		return rows.join("");
	}

	function startAssistant() {
		assistantEl = el("div", "msg assistant");
		blocks = {};
		append(assistantEl);
	}
	function block(idx, type) {
		if (!assistantEl) startAssistant();
		if (blocks[idx]) return blocks[idx];
		let b;
		if (type === "thinking") {
			const d = el("details", "thinking");
			d.appendChild(el("summary", "", "Thinking"));
			const body = el("div", "body");
			d.appendChild(body);
			b = { el: d, body, type, text: "" };
		} else {
			const body = el("div", "body");
			b = { el: body, body, type, text: "" };
		}
		blocks[idx] = b;
		if (type === "thinking" && toolGroup) toolGroup.querySelector(".gbody").appendChild(b.el);
		else {
			if (type === "text") closeGroup();
			assistantEl.appendChild(b.el);
		}
		return b;
	}
	let renderTimer = null;
	function scheduleRender(b) {
		b.dirty = true;
		if (renderTimer) return;
		renderTimer = setTimeout(() => {
			renderTimer = null;
			for (const k in blocks) {
				const x = blocks[k];
				if (x.dirty) { x.body.innerHTML = x.type === "thinking" ? esc(x.text).replace(/\n/g, "<br>") : md(x.text); x.dirty = false; }
			}
			scrollIfNear();
		}, 50);
	}
	function toolCard(id, name) {
		if (toolCards[id]) return toolCards[id];
		const card = el("details", "tool running");
		card.dataset.name = name || "tool";
		const sum = el("summary");
		sum.innerHTML = `<span class="tstate"></span><span class="tname">${esc(name || "tool")}</span> <span class="targs"></span>`;
		card.appendChild(sum);
		// Expanded, a call shows IN (what Pi sent) and OUT (what came back), each with Copy and Open (an editor
		// tab beside the chat), in the spirit of Claude Code's tool view.
		const inSec = ioSection("IN", () => card.inText || "", () => card.inLang || "json");
		inSec.classList.add("in");
		inSec.appendChild(el("pre", "targs-full"));
		const outSec = ioSection("OUT", () => card.outText || card.querySelector(".tresult").textContent, () => card.outLang || "plaintext");
		outSec.classList.add("out");
		outSec.appendChild(el("pre", "tresult"));
		card.append(inSec, outSec);
		toolCards[id] = card;
		const g = ensureGroup();
		g.querySelector(".gbody").appendChild(card);
		card.group = g;
		refreshGroup(g);
		scrollIfNear();
		return card;
	}
	// ---------- what's running right now ----------
	// A strip above the message box lists every tool call in progress with a clock and its latest output line,
	// and names it when a command starts another AI agent's CLI (so a `claude -p` run is never invisible).
	const AGENTS = [
		[/^(npx\s+)?claude\b/, "Claude Code CLI"],
		[/^(npx\s+)?codex\b/, "Codex CLI"],
		[/^(npx\s+)?gemini\b/, "Gemini CLI"],
		[/^agy\b/, "Antigravity CLI"],
		[/^cursor-agent\b/, "Cursor agent"],
		[/^(npx\s+)?opencode\b/, "opencode"],
		[/^aider\b/, "Aider"],
		[/^pi\s+(-p|--print|--mode)\b/, "Pi (another run)"],
	];
	function agentIn(command) {
		for (const seg of String(command || "").split(/&&|\|\||;|\||\n|\$\(/)) {
			const s = seg.trim().replace(/^(cd\s+\S+\s*)/, "").replace(/^(\w+=\S+\s+)+/, "");
			for (const [re, label] of AGENTS) if (re.test(s)) return label;
		}
		return "";
	}
	function fmtDuration(ms) {
		const s = Math.round(ms / 1000);
		return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
	}
	const SHOW_AFTER_MS = 5000; // a running call joins the activity panel only after this long
	const running = new Map(); // toolCallId -> {name, label, agent, start, last, card, bg}
	const background = new Map(); // id -> the same, for commands that launched something that keeps running
	let activityTimer = null;
	// A command that hands work to a process outliving it: a trailing `&`, nohup, setsid, disown, Start-Process, `start`.
	const BACKGROUND = /(^|[^&])&\s*$|\bnohup\b|\bsetsid\b|\bdisown\b|\bStart-Process\b|(^|[;&|]\s*)start\s+(\/b\s+)?["\w]/i;
	function activityStart(id, name, args, card, terminal = false) {
		const command = name === "bash" ? String((args && args.command) || "") : "";
		const agent = command ? agentIn(command) : "";
		if (agent) {
			card.classList.add("agentcall");
			card.querySelector(".tname").insertAdjacentHTML("afterend", ` <span class="agenttag"><i class="codicon codicon-hubot"></i> ${esc(agent)}</span>`);
		}
		const bg = !!command && BACKGROUND.test(command.trim());
		card.args = args;
		const subagent = name === "subagent";
		running.set(id, { id, name, label: argSummary(name, args), agent, start: Date.now(), last: "", out: "", card, bg, terminal, subagent, children: [] });
		drawActivity();
		if (!activityTimer) activityTimer = setInterval(drawActivity, 1000);
	}
	function activityOutput(id, out) {
		const r = running.get(id);
		if (!r) return;
		r.out = String(out);
		const lines = r.out.split("\n").map((l) => l.trim()).filter(Boolean);
		r.last = lines.length ? lines[lines.length - 1].slice(0, 160) : r.last;
		drawActivity();
	}
	// ---------- sub-agents (the subagent extension) ----------
	// Its progress updates carry each child: agent, task, status, turns, cost, and the child's own messages,
	// so each row can say what the child is doing right now.
	function childNow(res) {
		const msgs = res.messages || [];
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i];
			if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
			const call = [...m.content].reverse().find((b) => b.type === "toolCall");
			if (call) return `${call.name} ${argSummary(call.name, call.arguments)}`;
			const text = m.content.filter((b) => b.type === "text").map((b) => b.text).join(" ").replace(/\s+/g, " ").trim();
			if (text) return `“${text.length > 80 ? text.slice(0, 77) + "…" : text}”`;
		}
		return res.status === "pending" ? "waiting to start" : "starting";
	}
	function childLine(res) {
		const u = res.usage || {};
		const mark = { completed: "✓", failed: "✕", aborted: "■", running: "●", pending: "○" }[res.status] || "●";
		const bits = [`${mark} ${res.agent || "agent"}`];
		if (res.status === "running" || res.status === "pending") bits.push(childNow(res));
		else bits.push(res.status);
		if (u.turns) bits.push(`turn ${u.turns}`);
		if (u.cost) bits.push(`$${u.cost.toFixed(2)}`);
		return bits.join(" · ");
	}
	function activitySubagents(id, results) {
		const r = running.get(id);
		if (!r) return;
		r.children = results;
		const live = results.filter((x) => x.status === "running" || x.status === "pending");
		if (results.length === 1) r.last = childLine(results[0]);
		else r.last = `${live.length} running · ${results.filter((x) => x.status === "completed").length} done · ${results.length} total`;
		r.out = results.map(childLine).join("\n");
		drawActivity();
	}
	// Background sub-agents (subagent_start) return at once; keep each listed until subagent_result reports it
	// finished or subagent_cancel stops it. Pi itself decides when to collect them.
	function trackSubagentJobs(r, card) {
		if (replaying) return;
		const d = r.result && r.result.details;
		if (r.toolName === "subagent_start" && d && d.jobId && !r.isError) {
			const args = card.args || {};
			background.set(`job:${d.jobId}`, { id: `job:${d.jobId}`, name: "subagent", subagent: true, job: true, label: argSummary("subagent_start", args), start: Date.now(), last: "", out: "", card, children: [] });
			if (!activityTimer) activityTimer = setInterval(drawActivity, 1000);
			drawActivity();
		}
		// subagent_cancel's own result is the confirmation: "Cancelled" only when it reports the job stopped.
		if (r.toolName === "subagent_cancel" && card.args && card.args.jobId) {
			if (!r.isError && d && d.state === "stopped") jobCancelled(card.args.jobId, true);
			else jobCancelled(card.args.jobId, false, textOf(r.result && r.result.content).slice(0, 120));
		}
		if (r.toolName === "subagent_result" && card.args && card.args.jobId) {
			const stillRunning = d && d.state === "running";
			if (!stillRunning) background.delete(`job:${card.args.jobId}`);
			drawActivity();
		}
	}
	// Rows that just ended keep their place for a moment to say how they ended. "Stopped" / "Cancelled" appear
	// only after Pi confirms the end; a genuine failure stays longer and in red. A normal finish just disappears.
	const finished = new Map(); // id -> {...row, outcome: "stopped" | "cancelled" | "failed", text, until}
	function finish(id, r, outcome, text) {
		if (!r) return;
		const shown = r.job || r.bg || Date.now() - r.start >= SHOW_AFTER_MS; // only rows the user could see
		if (!shown) return;
		finished.set(id, { ...r, outcome, text, ended: Date.now(), until: Date.now() + (outcome === "failed" ? 10000 : 4000) });
		if (!activityTimer) activityTimer = setInterval(drawActivity, 1000);
	}
	function activityEnd(id, info = {}) {
		const r = running.get(id);
		running.delete(id);
		if (r) {
			const dur = fmtDuration(Date.now() - r.start);
			if (info.cancelled || (r.stopping && info.isError)) finish(id, r, "stopped", `Stopped · ${dur}`);
			else if (info.isError) finish(id, r, "failed", typeof info.exitCode === "number" ? `Failed (exit ${info.exitCode}) · ${dur}` : `Failed · ${dur}`);
			// The command returned, but what it launched may still be running: keep it in view until dismissed.
			else if (r.bg) background.set(id, { ...r, ended: Date.now() });
		}
		drawActivity();
	}
	// A short label for a running item: what it's doing, not how. The raw command stays one click away.
	function taskLabel(r) {
		if (r.subagent) return r.label;
		if (r.agent) return r.agent;
		if (r.name !== "bash") return `Running ${r.name}`;
		const cmd = String((r.card && r.card.inText) || r.label || "").trim();
		const first = cmd.split(/&&|\|\||;|\|/)[0].trim().replace(/^(\w+=\S+\s+)+/, "");
		let m;
		if (/\b(test|jest|vitest|pytest|mocha)\b/.test(cmd) && /\b(npm|pnpm|yarn|npx|pytest|jest|vitest|go|cargo|python)\b/.test(cmd)) return "Running tests";
		if ((m = first.match(/^(?:npm|pnpm|yarn)\s+(?:run\s+)?([\w:.-]+)/))) return m[1] === "install" || m[1] === "ci" || m[1] === "i" ? "Installing packages" : `Running ${m[1]}`;
		if ((m = first.match(/^git\s+([\w-]+)/))) return `git ${m[1]}`;
		if ((m = first.match(/^(?:python3?|node|deno|bun|ruby|bash|sh|pwsh|powershell)\s+(?:-\S+\s+)*([^\s"']+)/))) return `Running ${m[1].split(/[\\/]/).pop()}`;
		if (/^(sleep|timeout)\b/.test(first)) return "Waiting";
		return "Terminal running";
	}
	function drawActivity() {
		const box = $("activity");
		for (const [k, f] of finished) if (Date.now() > f.until) finished.delete(k);
		if (!running.size && !background.size && !finished.size) {
			box.hidden = true;
			box.innerHTML = "";
			box.classList.remove("open");
			clearInterval(activityTimer);
			activityTimer = null;
			return;
		}
		// Quick calls are already visible in the chat; the panel is for work that keeps going. A running call
		// appears here only once it has run for SHOW_AFTER_MS (the 1-second timer keeps checking until then).
		const longRunning = [...running.values()].filter((r) => Date.now() - r.start >= SHOW_AFTER_MS);
		if (!longRunning.length && !background.size && !finished.size) {
			box.hidden = true;
			box.innerHTML = "";
			return;
		}
		box.hidden = false;
		// One pill ("● 3 sub-agents running · 1m 20s"); click it for a panel listing each item.
		if (!box.querySelector(".apill")) {
			box.innerHTML = "";
			const pill = el("button", "apill");
			pill.innerHTML = `<span class="adot"></span><span class="ptext"></span><span class="ptime"></span><i class="codicon codicon-chevron-up"></i>`;
			pill.onclick = () => { box.classList.toggle("open"); drawActivity(); };
			const panel = el("div", "apanel");
			const list = el("div", "alist");
			const foot = el("div", "afoot");
			const all = el("button", "", "Stop all");
			all.title = "Stop everything listed: Pi's current run, your commands, and background sub-agents (Pi is asked to cancel those)";
			all.onclick = (e) => { e.stopPropagation(); stopAll(); };
			foot.appendChild(all);
			panel.append(list, foot);
			box.append(panel, pill);
		}
		const wanted = new Map();
		for (const r of longRunning) wanted.set(r.id, { ...r, live: true });
		for (const [key, r] of background) if (!wanted.has(key)) wanted.set(key, { ...r, live: false });
		for (const [key, f] of finished) if (!wanted.has(key)) wanted.set(key, { ...f, live: false, done: true });
		// The pill: a count of what's still going (or how the last thing ended), and the longest clock.
		const items = [...wanted.values()];
		const going = items.filter((r) => !r.done);
		const subs = going.reduce((n, r) => n + (r.subagent ? Math.max(1, (r.children || []).filter((c) => c.status === "running" || c.status === "pending").length || (r.job ? 1 : 0)) : 0), 0);
		const cmds = going.filter((r) => !r.subagent && r.live).length;
		const launched = going.filter((r) => !r.subagent && !r.live).length;
		const parts = [];
		if (subs) parts.push(`${subs} sub-agent${subs === 1 ? "" : "s"}`);
		if (cmds) parts.push(`${cmds} command${cmds === 1 ? "" : "s"}`);
		if (launched) parts.push(`${launched} launched`);
		const pill = box.querySelector(".apill");
		let ptext;
		if (!going.length) ptext = items.map((r) => r.text).join(" · "); // only ended rows left: say how they ended
		else if (going.length === 1 && !going[0].subagent) ptext = going[0].stopping ? `${taskLabel(going[0])} · stopping…` : taskLabel(going[0]);
		else ptext = `${parts.join(" · ")} running`;
		pill.querySelector(".ptext").textContent = ptext;
		pill.querySelector(".ptime").textContent = going.length ? fmtDuration(Date.now() - Math.min(...going.map((r) => r.start))) : "";
		const failed = items.some((r) => r.outcome === "failed");
		pill.className = `apill${!going.length ? (failed ? " failed" : " ended") : subs ? " sub" : going.some((r) => r.agent) ? " agent" : ""}`;
		pill.title = box.classList.contains("open") ? "Hide details" : "Show what's running";
		// The panel's rows are kept and updated in place (rebuilding them every second swallowed clicks).
		const list = box.querySelector(".alist");
		for (const row of [...list.children]) if (!wanted.has(row.dataset.key)) row.remove();
		if (!box.classList.contains("open")) return;
		for (const [key, r] of wanted) {
			let row = list.querySelector(`.arow[data-key="${CSS.escape(key)}"]`);
			if (!row) {
				row = buildActivityRow(key, r);
				list.appendChild(row);
			}
			const kind = r.done ? `ended ${r.outcome}` : r.subagent ? "sub" : r.live ? (r.agent ? "agent" : "") : "bg";
			row.className = `arow ${kind}${row.classList.contains("open") ? " open" : ""}${row.classList.contains("showcmd") ? " showcmd" : ""}`;
			row.querySelector("b").textContent = taskLabel(r);
			// The time column says the state when it isn't simply "running".
			const t = row.querySelector(".atime");
			if (r.done) t.textContent = r.text;
			else if (r.cancelling) t.textContent = "Cancelling…";
			else if (r.stopping) t.textContent = "Stopping…";
			else if (r.cancelError) t.textContent = "Couldn't cancel";
			else t.textContent = r.live || r.job ? fmtDuration(Date.now() - r.start) : `launched ${fmtDuration(Date.now() - r.start)} ago`;
			// One line under the label only where it adds something: sub-agent progress, a launch, an error.
			const sub = r.cancelError ? r.cancelError : r.subagent && r.live ? r.last : r.job && !r.done ? "Working in the background" : !r.live && !r.done && !r.job ? "Launched by a command; may still be running" : "";
			row.querySelector(".alast").textContent = sub;
			row.querySelector(".alast").hidden = !sub;
			const act = row.querySelector(".aact");
			// One action per item, named for what it really does; none once it has ended.
			act.hidden = !!r.done;
			act.disabled = !!(r.stopping || r.cancelling);
			if (r.job) { act.textContent = r.cancelling ? "Cancelling…" : "Cancel"; act.title = "Cancel this background sub-agent"; }
			else if (r.live) { act.textContent = r.stopping ? "Stopping…" : "Stop"; act.title = r.terminal ? "Stop this command" : "Stop Pi's current run, including this"; }
			else { act.textContent = "Hide"; act.title = "Remove from this list. A launched process can't be stopped from here; it keeps running."; }
			if (row.classList.contains("open")) {
				row.querySelector(".atail").textContent = r.job ? "Background sub-agents report no live progress. This clears when Pi collects the result or cancels it." : tail(r.out || "", 12) || "(no output yet)";
				row.querySelector(".araw").textContent = (r.card && r.card.inText) || r.label || "";
			}
		}
	}
	function stopAll() {
		const jobs = [...background.values()].filter((r) => r.job && !r.cancelling);
		if ([...running.values()].some((r) => r.terminal)) stopNow("abortBash");
		if ([...running.values()].some((r) => !r.terminal)) stopNow("abort");
		startCancel(jobs);
		for (const [k, r] of background) if (!r.job) background.delete(k);
		drawActivity();
	}
	// Every stop goes through here (top Stop, Esc, a row's Stop, Stop all), so rows say "Stopping…" and then
	// "Stopped" when Pi confirms; never "Failed" for a stop the user asked for.
	function stopNow(kind) {
		for (const x of running.values()) if (kind === "abortBash" ? x.terminal : !x.terminal) x.stopping = true;
		vscode.postMessage({ kind });
		drawActivity();
	}
	// Mark jobs as cancelling and give the confirmation 20 seconds; after that the row says it wasn't confirmed
	// and the Cancel button comes back (a row never sticks on "Cancelling…").
	function startCancel(jobs) {
		for (const r of jobs) {
			r.cancelling = true;
			r.cancelError = "";
			clearTimeout(r.cancelTimer);
			r.cancelTimer = setTimeout(() => jobCancelled(r.id.replace(/^job:/, ""), false, "no confirmation from Pi yet; it may still be running"), 20000);
		}
		if (jobs.length) vscode.postMessage({ kind: "cancelJobs", jobIds: jobs.map((r) => r.id.replace(/^job:/, "")) });
	}
	// Called when a background sub-agent's cancel is confirmed (or refused). `fromNotify`: the word came from a
	// notification, which any Pi extension can send, so it only counts for a cancel this panel actually asked for.
	function jobCancelled(jobId, ok, why, fromNotify) {
		const key = `job:${jobId}`;
		const r = background.get(key);
		if (!r) return;
		if (fromNotify && !r.cancelling) return;
		clearTimeout(r.cancelTimer);
		if (ok) {
			background.delete(key);
			finished.set(key, { ...r, cancelling: false, outcome: "cancelled", text: `Cancelled · ${fmtDuration(Date.now() - r.start)}`, ended: Date.now(), until: Date.now() + 4000 });
		} else {
			r.cancelling = false;
			r.cancelError = `Couldn't cancel: ${why || "Pi reported an error"}`;
		}
		if (!activityTimer) activityTimer = setInterval(drawActivity, 1000);
		drawActivity();
	}
	// ---------- messages waiting for Pi ----------
	// Sent while Pi is mid-step, a message waits until that step ends (a long command can take minutes).
	// Show it, with Send now (stop the step and send) and Cancel (back into the box).
	function renderQueue(steering, followUp) {
		const box = $("queue");
		const items = [...steering.map((t) => ({ t, kind: "steer" })), ...followUp.map((t) => ({ t, kind: "follow" }))];
		if (!items.length) { box.hidden = true; box.innerHTML = ""; return; }
		box.hidden = false;
		box.innerHTML = "";
		// One card for everything waiting: Pi's queue is cleared as a whole, so the buttons act on all of it
		// and say so.
		const n = items.length;
		const row = el("div", "qrow");
		const label = items.every((i) => i.kind === "follow") ? "Queued for when Pi is done" : "Waiting for Pi to finish the current step";
		row.innerHTML = `<i class="codicon codicon-clock"></i><div class="qtext"><span class="qlabel"></span><span class="qmsg"></span></div>`;
		row.querySelector(".qlabel").textContent = n > 1 ? `${label} (${n} messages)` : label;
		row.querySelector(".qmsg").textContent = items.map((i) => i.t).join("  ·  ");
		const now = el("button", "primary", "Send now");
		now.title = `Stop what Pi is doing and send ${n > 1 ? "these messages" : "this message"} now`;
		now.onclick = () => vscode.postMessage({ kind: "sendNow" });
		const cancel = el("button", "", "Cancel");
		cancel.title = `Take ${n > 1 ? "them" : "it"} back into the message box`;
		cancel.onclick = () => vscode.postMessage({ kind: "unqueue" });
		row.append(now, cancel);
		box.appendChild(row);
	}
	// Put text back in the message box without losing what's already typed there.
	function restoreText(text, replace) {
		if (!text) return;
		const cur = input.value.trim();
		input.value = replace || !cur ? text : `${input.value.replace(/\s+$/, "")}\n\n${text}`;
		autoGrow();
		input.focus();
		input.setSelectionRange(input.value.length, input.value.length);
	}
	// Forget everything live (a new session, a redraw, or Pi stopping): the pill, queue cards and open questions.
	function clearLiveState() {
		suggestion = "";
		finished.clear();
		for (const k of Object.keys(extStatuses)) delete extStatuses[k];
		$("hint").textContent = "";
		running.clear();
		background.clear();
		termBusy = 0;
		drawActivity();
		renderQueue([], []);
		pendingDialogs.length = 0;
		dialog.innerHTML = "";
		dialog.classList.remove("open");
		closeGroup();
		assistantEl = null;
		// Cards from before a redraw are detached from the screen: forget them, or the same tool ids would reuse
		// them and nothing would be drawn.
		for (const k of Object.keys(toolCards)) delete toolCards[k];
		for (const k of Object.keys(termCards)) delete termCards[k];
		updatePlaceholder();
	}
	function notBusyNote(what) {
		append(el("div", "note", `Wait for Pi to finish (or stop it) before you ${what} a message.`));
	}
	function tail(text, n) {
		return String(text).replace(/\s+$/, "").split("\n").slice(-n).join("\n");
	}
	function buildActivityRow(key, r) {
		const row = el("div", "arow");
		row.dataset.key = key;
		const what = r.subagent ? (r.job ? "sub-agent (background)" : "sub-agent") : r.agent || (r.name === "bash" ? "terminal" : r.name);
		// Collapsed: dot, icon, short label, time or state, one action. Expanded: Output, then the raw command
		// behind "Show command", then a link to the full call in the chat.
		row.innerHTML = `<span class="adot"></span><i class="codicon codicon-${r.subagent ? "organization" : r.agent ? "hubot" : r.name === "bash" ? "terminal" : "tools"}"></i>` +
			`<b></b><span class="acmd"></span><span class="atime"></span><button class="aact"></button><div class="alast"></div>` +
			`<div class="adetail"><div class="alabel">Output</div><pre class="atail"></pre>` +
			`<div class="alinks"><button class="link atoggle">Show command</button><button class="link ajump">Show in the chat</button></div>` +
			`<pre class="araw"></pre></div>`;
		row.querySelector("b").textContent = what;
		row.title = "Click for details";
		row.onclick = (e) => {
			if (e.target.closest(".adetail")) return; // clicks inside the details don't fold the row
			row.classList.toggle("open");
			drawActivity();
		};
		row.querySelector(".atoggle").onclick = (e) => {
			e.stopPropagation();
			row.classList.toggle("showcmd");
			e.target.textContent = row.classList.contains("showcmd") ? "Hide command" : "Show command";
			drawActivity();
		};
		row.querySelector(".aact").onclick = (e) => {
			e.stopPropagation();
			const cur = running.get(key) || background.get(key) || r;
			if (cur.job) {
				startCancel([cur]);
			} else if (running.has(key)) {
				// "Stopping…" until Pi confirms the end; then the row says "Stopped" (never before).
				stopNow(cur.terminal ? "abortBash" : "abort"); // abort stops Pi's whole run
			} else {
				background.delete(key);
			}
			drawActivity();
		};
		row.querySelector(".ajump").onclick = (e) => {
			e.stopPropagation();
			const card = (running.get(key) || background.get(key) || r).card;
			if (card.group) card.group.open = true;
			card.open = true;
			card.scrollIntoView({ block: "center" });
		};
		return row;
	}
	function setToolArgs(card, name, args) {
		card.querySelector(".targs").textContent = argSummary(name, args);
		card.dataset.args = argSummary(name, args).slice(0, 60);
		refreshGroup(card.group);
		// IN: a bash call shows its command as it would be typed; other tools show their arguments.
		card.inText = name === "bash" && args && args.command ? args.command : JSON.stringify(args, null, 2);
		if ((name === "edit" || name === "write") && args && args.path) {
			card.filePath = args.path;
			if (name === "write" && typeof args.content === "string") card.writeLines = args.content.split("\n").length;
		}
		card.inLang = name === "bash" ? "shellscript" : "json";
		card.querySelector(".targs-full").textContent = card.inText;
		const p = args && args.path;
		if (p && (name === "read" || name === "write" || name === "edit")) {
			const t = card.querySelector(".targs");
			t.classList.add("link");
			t.onclick = (e) => { e.preventDefault(); vscode.postMessage({ kind: "openFile", path: p }); };
		}
	}
	// ---------- `!` terminal: a command you run yourself, shown as a terminal card ----------
	const termCards = {}; // request id -> {card, out}
	function termCard(id, command, excluded, open) {
		closeGroup();
		const card = el("details", "tool term running");
		card.open = open;
		card.dataset.name = "terminal";
		const sum = el("summary");
		sum.innerHTML = `<span class="tstate"></span><i class="codicon codicon-terminal"></i> <span class="tname">$</span> <span class="targs"></span>` +
			(excluded ? ' <span class="tbadge" title="!! keeps this output out of what Pi sends to the model">not shared with Pi</span>' : "");
		sum.querySelector(".targs").textContent = command;
		card.appendChild(sum);
		card.inText = command;
		card.inLang = "shellscript";
		const outSec = ioSection("OUT", () => termCards[id]?.out ?? card.outText ?? "", () => "plaintext");
		outSec.classList.add("out");
		outSec.appendChild(el("pre", "tresult"));
		card.appendChild(outSec);
		termCards[id] = { card, out: "" };
		append(card);
		return card;
	}
	function termDone(card, info) {
		card.classList.remove("running");
		const failed = !info.ok || info.cancelled || (typeof info.exitCode === "number" && info.exitCode !== 0);
		card.classList.add(failed ? "failed" : "ok");
		const bits = [];
		if (info.cancelled) bits.push("stopped");
		else if (typeof info.exitCode === "number") bits.push(`exit ${info.exitCode}`);
		if (info.truncated) bits.push("output truncated");
		card.querySelector("summary").insertAdjacentHTML("beforeend", ` <span class="tdur">${esc(bits.join(" · "))}</span>`);
		if (info.error) card.querySelector(".tresult").textContent = info.error;
		if (info.fullOutputPath) {
			const a = el("button", "link fulllog", "Open the full output");
			a.onclick = () => vscode.postMessage({ kind: "openFile", path: info.fullOutputPath });
			card.appendChild(a);
		}
	}

	// A labelled IN / OUT block with Copy and Open buttons; the text is read when clicked, so it is always current.
	function ioSection(label, getText, getLang) {
		const sec = el("div", "io");
		const head = el("div", "iohead", `<span>${label}</span>`);
		const copy = el("button", "icon", '<i class="codicon codicon-copy"></i>');
		copy.title = "Copy";
		copy.onclick = (e) => { e.stopPropagation(); copyText(getText(), copy); };
		const open = el("button", "icon", '<i class="codicon codicon-link-external"></i>');
		open.title = "Open in an editor tab beside the chat";
		open.onclick = (e) => { e.stopPropagation(); vscode.postMessage({ kind: "openText", text: getText(), language: getLang() }); };
		head.append(copy, open);
		sec.appendChild(head);
		return sec;
	}
	function copyText(text, btn) {
		vscode.postMessage({ kind: "copy", text });
		if (btn) {
			const i = btn.querySelector("i");
			i.className = "codicon codicon-check";
			setTimeout(() => (i.className = "codicon codicon-copy"), 1200);
		}
	}
	// Copy buttons on code blocks inside a rendered message.
	function decorateCode(container) {
		for (const pre of container.querySelectorAll("pre")) {
			if (pre.querySelector(".codecopy")) continue;
			const b = el("button", "icon codecopy", '<i class="codicon codicon-copy"></i>');
			b.title = "Copy code";
			b.onclick = () => copyText(pre.querySelector("code")?.textContent ?? pre.textContent, b);
			pre.appendChild(b);
		}
	}
	function finishAssistant(msg) {
		if (!assistantEl) startAssistant();
		(msg.content || []).forEach((c, i) => {
			if (c.type === "text") { if (!c.text.trim() && !blocks[i]) return; const b = block(i, "text"); b.text = c.text; b.body.innerHTML = md(c.text); }
			else if (c.type === "thinking") { const b = block(i, "thinking"); b.text = c.thinking || ""; b.body.innerHTML = esc(b.text).replace(/\n/g, "<br>"); }
			else if (c.type === "toolCall") { const card = toolCard(c.id, c.name); setToolArgs(card, c.name, c.arguments); }
		});
		for (const k in blocks) if (blocks[k].type === "thinking" && !blocks[k].text.trim()) blocks[k].el.remove();
		// Copy for the reply's text, and for each code block in it.
		const replyText = (msg.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n\n").trim();
		if (replyText && assistantEl) {
			decorateCode(assistantEl);
			const acts = el("div", "macts");
			const cp = el("button", "icon", '<i class="codicon codicon-copy"></i>');
			cp.title = "Copy reply";
			cp.onclick = () => copyText(replyText, cp);
			acts.appendChild(cp);
			assistantEl.appendChild(acts);
		}
		if (msg.stopReason === "error") append(el("div", "note error", esc(msg.errorMessage || "Model error")));
		if (msg.stopReason === "aborted") append(el("div", "note", "Stopped."));
		assistantEl = null;
		scrollIfNear();
	}

	function onRecord(r) {
		switch (r.type) {
			case "message_start":
				if (r.message.role === "user") userMessage(r.message);
				else if (r.message.role === "assistant") startAssistant();
				else if (r.message.role === "custom" && r.message.display) append(el("div", "note custom", md(textOf(r.message.content))));
				break;
			case "message_update": {
				const e = r.assistantMessageEvent || {};
				if (e.type === "text_delta") { const b = block(e.contentIndex, "text"); b.text += e.delta; scheduleRender(b); }
				else if (e.type === "thinking_delta") { const b = block(e.contentIndex, "thinking"); b.text += e.delta; scheduleRender(b); }
				else if (e.type === "toolcall_start") toolCard(e.id, e.toolName);
				else if (e.type === "toolcall_end" && e.toolCall) setToolArgs(toolCard(e.toolCall.id, e.toolCall.name), e.toolCall.name, e.toolCall.arguments);
				break;
			}
			case "message_end":
				if (r.message.role === "assistant") finishAssistant(r.message);
				break;
			case "tool_execution_start": {
				const c = toolCard(r.toolCallId, r.toolName);
				setToolArgs(c, r.toolName, r.args);
				activityStart(r.toolCallId, r.toolName, r.args, c);
				break;
			}
			case "tool_execution_update": {
				const c = toolCards[r.toolCallId];
				if (c && r.partialResult) {
					const out = textOf(r.partialResult.content);
					c.querySelector(".tresult").textContent = out.slice(-4000);
					activityOutput(r.toolCallId, out);
					const subs = r.partialResult.details && r.partialResult.details.results;
					if (Array.isArray(subs)) activitySubagents(r.toolCallId, subs);
				}
				break;
			}
			case "tool_execution_end": {
				const c = toolCard(r.toolCallId, r.toolName);
				activityEnd(r.toolCallId, { isError: r.isError });
				trackSubagentJobs(r, c);
				c.classList.remove("running");
				c.classList.add(r.isError ? "failed" : "ok");
				if (typeof r.durationMs === "number" && r.durationMs >= 1000) c.querySelector("summary").insertAdjacentHTML("beforeend", ` <span class="tdur">${esc(fmtDuration(r.durationMs))}</span>`);
				const diff = r.result && r.result.details && r.result.details.diff;
				if (typeof diff === "string" && diff.trim()) {
					// Edits carry a ready-made diff from Pi: show it as +/- lines (idea from dairycode/pi-agent-sidebar, MIT).
					const res = c.querySelector(".tresult");
					res.classList.add("diff");
					c.classList.add("has-diff");
					res.innerHTML = renderDiff(diff);
					c.outText = diff;
					c.outLang = "diff";
					const adds = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
					const dels = diff.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
					c.querySelector(".targs").insertAdjacentHTML("afterend", ` <span class="dstat"><span class="add">+${adds}</span> <span class="del">−${dels}</span></span>`);
					addChange(c.group, c.filePath, adds, dels, diff);
				} else {
					const txt = textOf(r.result && r.result.content);
					c.outText = txt; // the whole output, for Copy and Open; the card shows a capped view
					// A whole-file write has no diff from Pi: list it as changed with its line count.
					if (c.dataset.name === "write" && c.filePath && !r.isError) addChange(c.group, c.filePath, c.writeLines || 0, 0, null);
					c.querySelector(".tresult").textContent = txt.length > 6000 ? txt.slice(0, 6000) + "\n… (truncated here; Open shows all of it)" : txt;
				}
				refreshGroup(c.group);
				break;
			}
			case "bash_execution_update": {
				// Live output of a `!` command typed in the message box.
				const t = termCards[r.id];
				if (t) {
					t.out += r.delta || "";
					const pre = t.card.querySelector(".tresult");
					pre.textContent = t.out.slice(-8000);
					activityOutput(r.id, t.out);
					scrollIfNear();
				}
				break;
			}
			case "agent_settled":
				// Nothing is running once Pi settles, even if a tool never reported its end (an abort, say).
				// An aborted run is Pi's confirmation that what it was running stopped.
				for (const [id, x] of running) {
					if (x.terminal) continue;
					running.delete(id);
					if (r.aborted || x.stopping) finish(id, x, "stopped", `Stopped · ${fmtDuration(Date.now() - x.start)}`);
				}
				drawActivity();
				renderQueue([], []);
				// Questions from the finished run can no longer be answered.
				pendingDialogs.length = 0;
				dialog.innerHTML = "";
				dialog.classList.remove("open");
				break;
			case "queue_update":
				renderQueue(r.steering || [], r.followUp || []);
				break;
			case "compaction_end":
				append(el("div", "note", r.result ? `Context compacted: ${fmtTokens(r.result.tokensBefore)} → ~${fmtTokens(r.result.estimatedTokensAfter)} tokens.` : `Compaction ${r.aborted ? "stopped" : "failed"}${r.errorMessage ? ": " + esc(r.errorMessage) : ""}.`));
				break;
			case "auto_retry_start":
				append(el("div", "note", `Retrying (${r.attempt}/${r.maxAttempts})${r.errorMessage ? ": " + esc(r.errorMessage) : ""}…`));
				break;
			case "auto_retry_end":
				if (!r.success) append(el("div", "note error", esc(r.finalError || "Retry failed")));
				break;
			case "extension_error":
				append(el("div", "note error", `Extension error (${esc(r.event)}): ${esc(r.error)}`));
				break;
			case "extension_ui_request":
				onUiRequest(r);
				break;
		}
	}

	// ---------- extension UI (questions from Pi extensions) ----------
	// Questions wait in line: a second one arriving (say, two parallel tool calls each asking) must not
	// replace the first, or the first would never get an answer.
	const pendingDialogs = [];
	function respond(id, payload) {
		vscode.postMessage({ kind: "uiResponse", id, payload });
		pendingDialogs.shift();
		dialog.innerHTML = "";
		dialog.classList.remove("open");
		if (pendingDialogs.length) showDialog(pendingDialogs[0]);
	}
	function onUiRequest(r) {
		const m = r.method;
		if (m === "notify") {
			// A direct cancel command (if the subagent add-on provides one) reports back as a notification:
			// update the row in place instead of adding a line to the chat.
			const msg = String(r.message || "");
			const ok = msg.match(/^Cancelled background sub-agent .*\(([0-9a-f-]{8,64})\)$/i);
			const bad = msg.match(/^Couldn't cancel background sub-agent .*\(([0-9a-f-]{8,64})\): (.*)$/i);
			if (ok) return jobCancelled(ok[1], true, "", true);
			if (bad) return jobCancelled(bad[1], false, bad[2], true);
			append(el("div", "note " + (r.notifyType || "info"), esc(msg)));
			return;
		}
		if (m === "setStatus") { if (r.statusText) extStatuses[r.statusKey] = r.statusText; else delete extStatuses[r.statusKey]; $("hint").textContent = Object.values(extStatuses).join("  "); return; }
		if (m === "set_editor_text" || m === "setEditorText") { if (typeof r.text === "string") { input.value = r.text; autoGrow(); } return; }
		if (!["select", "confirm", "input", "editor"].includes(m)) return;
		pendingDialogs.push(r);
		if (pendingDialogs.length === 1) showDialog(r);
		// Pi answers a question itself when its timeout runs out; drop the card then, and tell the host.
		if (typeof r.timeout === "number" && r.timeout > 0) {
			setTimeout(() => {
				const i = pendingDialogs.indexOf(r);
				if (i < 0) return; // already answered
				pendingDialogs.splice(i, 1);
				vscode.postMessage({ kind: "dialogExpired", id: r.id });
				dialog.innerHTML = "";
				dialog.classList.remove("open");
				if (pendingDialogs.length) showDialog(pendingDialogs[0]);
				append(el("div", "note", `A question timed out: ${esc(r.title || "Pi asked something")}`));
			}, r.timeout);
		}
	}
	function showDialog(r) {
		const m = r.method;
		dialog.innerHTML = "";
		if (pendingDialogs.length > 1) dialog.appendChild(el("div", "dmsg", `${pendingDialogs.length - 1} more question${pendingDialogs.length > 2 ? "s" : ""} waiting`));
		dialog.classList.add("open");
		dialog.appendChild(el("div", "dtitle", esc(r.title || "Pi asks")));
		if (r.message) dialog.appendChild(el("div", "dmsg", md(r.message)));
		const row = el("div", "drow");
		if (m === "select") {
			(r.options || []).forEach((opt) => { const b = el("button", "", esc(opt)); b.onclick = () => respond(r.id, { value: opt }); row.appendChild(b); });
		} else if (m === "confirm") {
			const y = el("button", "primary", "Yes"); y.onclick = () => respond(r.id, { confirmed: true });
			const n = el("button", "", "No"); n.onclick = () => respond(r.id, { confirmed: false });
			row.append(y, n);
		} else {
			const f = el(m === "editor" ? "textarea" : "input", "dinput");
			if (m === "editor") { f.rows = 6; f.value = r.prefill || ""; } else f.placeholder = r.placeholder || "";
			dialog.appendChild(f);
			const ok = el("button", "primary", "OK"); ok.onclick = () => respond(r.id, { value: f.value });
			row.append(ok);
			setTimeout(() => f.focus(), 0);
		}
		const cancel = el("button", "", "Cancel"); cancel.onclick = () => respond(r.id, { cancelled: true });
		row.appendChild(cancel);
		dialog.appendChild(row);
	}

	// ---------- header controls ----------
	// Model picker: our own menu (VS Code webviews won't let code open a native <select>), opening upward,
	// with a filter box because Pi can list dozens of models.
	const modelKey = (m) => `${m.provider}::${m.id}`;
	function renderModels() {
		const cur = models.find((m) => modelKey(m) === currentModelKey);
		$("model-name").textContent = cur ? cur.name || cur.id : "Model";
	}
	function closeModelMenu() { document.querySelector(".modelmenu")?.remove(); }
	function openModelMenu() {
		closeCtxMenu();
		const menu = el("div", "modelmenu");
		const q = el("input", "mfilter");
		q.placeholder = "Filter models";
		const list = el("div", "mlist");
		const draw = () => {
			const f = q.value.trim().toLowerCase();
			const byProvider = {};
			for (const m of models) {
				if (f && !`${m.name || ""} ${m.id} ${m.provider}`.toLowerCase().includes(f)) continue;
				(byProvider[m.provider] = byProvider[m.provider] || []).push(m);
			}
			list.innerHTML = "";
			for (const prov of Object.keys(byProvider).sort()) {
				list.appendChild(el("div", "mgroup", esc(prov)));
				for (const m of byProvider[prov]) {
					const b = el("button", "mitem" + (modelKey(m) === currentModelKey ? " cur" : ""), `<span>${esc(m.name || m.id)}</span>${modelKey(m) === currentModelKey ? '<i class="codicon codicon-check"></i>' : ""}`);
					b.title = `${m.provider} / ${m.id}`;
					b.onclick = () => { closeModelMenu(); currentModelKey = modelKey(m); renderModels(); vscode.postMessage({ kind: "setModel", provider: m.provider, modelId: m.id }); };
					list.appendChild(b);
				}
			}
			if (!list.children.length) list.appendChild(el("div", "mgroup", "No match"));
		};
		q.oninput = draw;
		q.onkeydown = (e) => {
			if (e.key === "Escape") closeModelMenu();
			if (e.key === "Enter") list.querySelector(".mitem")?.click();
		};
		menu.append(list, q);
		$("box").appendChild(menu);
		draw();
		list.querySelector(".cur")?.scrollIntoView({ block: "center" });
		q.focus();
	}
	function renderState(msg) {
		const st = msg.state || {}, stats = msg.stats || {};
		if (st.model) {
			currentModelKey = modelKey(st.model);
			if (!models.some((m) => modelKey(m) === currentModelKey)) models.push(st.model);
			renderModels();
		}
		renderEffort(msg.levels, st.thinkingLevel || "off");
		const cu = stats.contextUsage;
		if (cu && cu.contextWindow) {
			const pct = cu.percent == null ? null : Math.round(cu.percent);
			const ring = $("ring");
			ring.style.setProperty("--pct", String(pct || 0));
			ring.className = pct >= 80 ? "hot" : pct >= 60 ? "warm" : "";
			$("ctx-text").textContent = pct == null ? "–" : `${pct}%`;
			ctxInfo = cu.tokens == null ? `Context: unknown until the next reply (window ${fmtTokens(cu.contextWindow)})` : `Context: ${cu.tokens.toLocaleString()} of ${cu.contextWindow.toLocaleString()} tokens`;
		}
		autoCompact = st.autoCompactionEnabled !== false;
		$("ctx").title = `${ctxInfo}\nAuto-compact: ${autoCompact ? "on" : "off"} · click for options`;
		$("cost").textContent = stats.cost ? `$${stats.cost.toFixed(2)}` : "";
		if (msg.cwd) $("cwd") && ($("cwd").textContent = msg.cwd);
	}
	$("model-pick").onclick = (e) => {
		e.stopPropagation();
		if (document.querySelector(".modelmenu")) closeModelMenu();
		else openModelMenu();
	};
	document.addEventListener("click", (e) => { if (!e.target.closest || !e.target.closest(".modelmenu")) closeModelMenu(); });
	// Context ring menu: usage, compact now, and Pi's built-in auto-compaction switch (on by default in Pi).
	let ctxInfo = "Context: unknown until the first reply", autoCompact = true;
	function closeCtxMenu() { document.querySelector(".ctxmenu")?.remove(); }
	$("ctx").onclick = (e) => {
		e.stopPropagation();
		if (document.querySelector(".ctxmenu")) return closeCtxMenu();
		const menu = el("div", "ctxmenu");
		menu.appendChild(el("div", "cinfo", esc(ctxInfo)));
		const now = el("button", "", '<i class="codicon codicon-fold"></i> Compact now');
		now.onclick = () => { closeCtxMenu(); vscode.postMessage({ kind: "compact" }); };
		const auto = el("button", "", `<i class="codicon codicon-${autoCompact ? "pass-filled" : "circle-large-outline"}"></i> Auto-compact when nearly full`);
		auto.title = "Pi summarizes older messages automatically when the context window is nearly full";
		auto.onclick = () => { closeCtxMenu(); vscode.postMessage({ kind: "setAutoCompaction", enabled: !autoCompact }); };
		menu.append(now, auto);
		$("box").appendChild(menu);
	};
	document.addEventListener("click", (e) => { if (!e.target.closest || !e.target.closest(".ctxmenu")) closeCtxMenu(); });
	// Effort bar: one segment per level the model supports, filled up to the current one. Click a segment to set it.
	function renderEffort(levels, current) {
		const box = $("effort"), segs = box.querySelector(".segs");
		const usable = levels.filter((l) => l !== "off");
		const idx = usable.indexOf(current);
		segs.innerHTML = "";
		usable.forEach((l, i) => {
			const b = el("button", "seg" + (i <= idx ? " on" : ""));
			b.title = `Effort: ${l}`;
			b.onclick = () => vscode.postMessage({ kind: "setThinking", level: l === current && levels.includes("off") ? "off" : l });
			segs.appendChild(b);
		});
		box.querySelector(".elabel").textContent = usable.length ? current : "no thinking";
		box.classList.toggle("disabled", !usable.length);
	}
	$("btn-compact").onclick = () => vscode.postMessage({ kind: "compact" });
	$("btn-export").onclick = () => vscode.postMessage({ kind: "export" });
	$("btn-rename").onclick = () => vscode.postMessage({ kind: "rename" });
	$("btn-new").onclick = () => vscode.postMessage({ kind: "newChat" });
	$("btn-clear").onclick = () => vscode.postMessage({ kind: "newSession" });
	// Stop: Pi's run if it's busy (abort also stops a `!` command); otherwise just the running `!` command.
	$("btn-stop").onclick = () => stopNow(busy ? "abort" : "abortBash");
	$("btn-attach").onclick = () => vscode.postMessage({ kind: "attach" });

	// ---------- composer ----------
	function renderAttachments() {
		const box = $("attachments");
		box.innerHTML = "";
		const all = attachments.map((a, i) => ({ label: (a.image ? "🖼 " : "📄 ") + a.name, remove: () => attachments.splice(i, 1) }))
			.concat(pasted.map((p, i) => ({ label: "🖼 pasted image " + (i + 1), remove: () => pasted.splice(i, 1) })));
		for (const a of all) {
			const chip = el("span", "chip", esc(a.label) + ' <b title="Remove">×</b>');
			chip.querySelector("b").onclick = () => { a.remove(); renderAttachments(); };
			box.appendChild(chip);
		}
	}
	function send(followUp) {
		const text = input.value.trim();
		if (!text && !attachments.length && !pasted.length) return;
		suggestion = ""; // it was for the turn just answered
		updatePlaceholder();
		follow = true; // sending always brings you back to the bottom
		toBottom();
		if (/^!/.test(text) && !attachments.length && !pasted.length) {
			// `!cmd` runs a shell command now and shares its output with Pi next turn; `!!cmd` keeps it private.
			const excluded = text.startsWith("!!");
			const command = text.replace(/^!!?/, "").trim();
			if (!command) return;
			vscode.postMessage({ kind: "bash", command, excluded });
			input.value = "";
			autoGrow();
			hideSlash();
			return;
		}
		vscode.postMessage({ kind: "prompt", text, files: attachments, pastedImages: pasted, followUp });
		input.value = "";
		autoGrow();
		attachments = []; pasted = [];
		renderAttachments();
		hideSlash();
	}
	$("btn-send").onclick = () => send(false);

	let slashItems = [], slashIndex = 0;
	function hideSlash() { slash.classList.remove("open"); slashItems = []; }
	function updateSlash() {
		const v = input.value;
		const m = v.match(/^\/(\S*)$/);
		if (!m) return hideSlash();
		const q = m[1].toLowerCase();
		slashItems = commands.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 10);
		if (!slashItems.length) return hideSlash();
		slashIndex = Math.min(slashIndex, slashItems.length - 1);
		slash.innerHTML = slashItems.map((c, i) => `<div class="sitem${i === slashIndex ? " sel" : ""}" data-i="${i}"><b>/${esc(c.name)}</b> <span>${esc(c.description || "")}</span></div>`).join("");
		slash.classList.add("open");
		slash.querySelectorAll(".sitem").forEach((d) => (d.onclick = () => pickSlash(+d.dataset.i)));
	}
	function pickSlash(i) { input.value = `/${slashItems[i].name} `; hideSlash(); input.focus(); }
	function autoGrow() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 240) + "px"; }
	input.addEventListener("input", () => { slashIndex = 0; updateSlash(); autoGrow(); });
	$("box").addEventListener("click", (e) => { if (e.target.id === "box" || e.target.id === "toolbar") input.focus(); });
	input.addEventListener("keydown", (e) => {
		if (slash.classList.contains("open")) {
			if (e.key === "ArrowDown") { slashIndex = (slashIndex + 1) % slashItems.length; updateSlash(); e.preventDefault(); return; }
			if (e.key === "ArrowUp") { slashIndex = (slashIndex - 1 + slashItems.length) % slashItems.length; updateSlash(); e.preventDefault(); return; }
			if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { pickSlash(slashIndex); e.preventDefault(); return; }
			if (e.key === "Escape") { hideSlash(); return; }
		}
		// Tab in an empty box takes the suggested next message (then edit it or press Enter).
		if (e.key === "Tab" && !e.shiftKey && !input.value && suggestion && !busy) {
			e.preventDefault();
			input.value = suggestion;
			autoGrow();
			input.setSelectionRange(input.value.length, input.value.length);
			return;
		}
		if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(e.altKey); }
		if (e.key === "Escape" && (busy || termBusy)) stopNow(busy ? "abort" : "abortBash");
	});
	input.addEventListener("paste", (e) => {
		for (const item of e.clipboardData.items) {
			if (item.type.startsWith("image/")) {
				const reader = new FileReader();
				reader.onload = () => { pasted.push({ type: "image", data: String(reader.result).split(",")[1], mimeType: item.type }); renderAttachments(); };
				reader.readAsDataURL(item.getAsFile());
				e.preventDefault();
			}
		}
	});

	// ---------- messages from the extension ----------
	window.addEventListener("message", (ev) => {
		const m = ev.data;
		switch (m.kind) {
			case "record": onRecord(m.rec); break;
			case "status": setStatus(m.status, m.detail); break;
			case "suggestion": suggestion = m.text || ""; updatePlaceholder(); break;
			case "cancelFailed": jobCancelled(m.id, false, m.why); break;
			case "forking":
				// A fork tab can't take input until Pi has made the fork (the host refuses it too).
				input.disabled = !!m.on;
				$("btn-send").disabled = !!m.on;
				if (m.on) input.placeholder = "Setting up the fork…";
				else updatePlaceholder();
				break;
			case "state": renderState(m); break;
			case "models": models = m.models; renderModels(); break;
			case "commands": commands = m.commands; break;
			case "attached": attachments.push(...m.files); renderAttachments(); input.focus(); break;
			case "error":
				append(el("div", "note error", esc(m.text)));
				// A rejected prompt gives its text back, so nothing typed is lost.
				if (m.restore) restoreText(m.restore);
				break;
			case "restore": restoreText(m.text, m.force); break;
			case "cleared":
				// A new session (or a redraw): nothing from before should linger.
				log.innerHTML = "";
				clearLiveState();
				if (!m.silent) append(el("div", "note center", "New session"));
				break;
			case "bashStart": {
				const card = termCard(m.id, m.command, m.excluded, true);
				activityStart(m.id, "bash", { command: m.command }, card, true);
				termBusy++;
				$("btn-stop").hidden = false;
				break;
			}
			case "bashEnd": {
				const t = termCards[m.id];
				activityEnd(m.id, { cancelled: m.cancelled, isError: !m.ok || (typeof m.exitCode === "number" && m.exitCode !== 0), exitCode: m.exitCode });
				termBusy = Math.max(0, termBusy - 1);
				$("btn-stop").hidden = !busy && !termBusy;
				if (!t) break;
				if (m.output != null && m.output.length >= t.out.length) t.out = m.output;
				t.card.querySelector(".tresult").textContent = t.out.slice(-8000) || (m.ok ? "(no output)" : "");
				termDone(t.card, m);
				break;
			}
			case "edited": {
				// Add a way back to the version before the edit.
				const n = log.querySelector(".note.edited:not(.linked)");
				if (n && m.parentFile) {
					n.classList.add("linked");
					const a = el("button", "link", "Open the version before");
					a.title = `“${m.parentTitle}” is kept in the sidebar`;
					a.onclick = () => vscode.postMessage({ kind: "openSession", file: m.parentFile });
					n.append(" · ", a);
				}
				break;
			}
			case "forked": {
				// A quiet line under the message that was forked, linking to the new tab.
				const box = log.querySelector(`.msg.user[data-index="${m.index}"]`);
				if (!box) break;
				box.nextElementSibling?.classList.contains("forkedline") && box.nextElementSibling.remove();
				const line = el("div", "note forkedline", '<i class="codicon codicon-repo-forked"></i> Forked into a new tab · ');
				const a = el("button", "link", "Show");
				a.onclick = () => vscode.postMessage({ kind: "showFork", index: m.index });
				line.appendChild(a);
				box.after(line);
				break;
			}
			case "forkInfo": {
				// Banner at the top of a forked chat, linking back to the original.
				log.querySelector(".forkbanner")?.remove();
				const b = el("div", "forkbanner");
				b.innerHTML = `<i class="codicon codicon-repo-forked"></i><span>Fork of <b>${esc(m.parentTitle || "another chat")}</b>${m.at ? ` · from “${esc(m.at.length > 60 ? m.at.slice(0, 57) + "…" : m.at)}”` : ""}</span>`;
				if (m.parentFile) {
					const a = el("button", "link", "Open original");
					a.onclick = () => vscode.postMessage({ kind: "openSession", file: m.parentFile });
					b.appendChild(a);
				}
				$("empty")?.remove();
				log.prepend(b);
				break;
			}
			case "persist": vscode.setState(m.state); break;
			case "history": {
				// A tab reopened after a reload: redraw the saved conversation from Pi's session. While replaying,
				// nothing is live: old background sub-agent starts must not come back as "running".
				replaying = true;
				try {
					for (const msg of m.messages) {
						// One odd message must not stop the rest of the chat from drawing.
						try {
							if (msg.role === "user") userMessage(msg);
							else if (msg.role === "assistant") finishAssistant(msg);
							else if (msg.role === "toolResult") onRecord({ type: "tool_execution_end", toolCallId: msg.toolCallId, toolName: msg.toolName, result: { content: msg.content, details: msg.details }, isError: msg.isError });
							else if (msg.role === "custom" && msg.display) append(el("div", "note custom", md(textOf(msg.content))));
							else if (msg.role === "compactionSummary") append(el("div", "note center", "Earlier messages were compacted"));
							else if (msg.role === "bashExecution") {
								const id = `saved-${Math.random().toString(36).slice(2)}`;
								const card = termCard(id, msg.command, msg.excludeFromContext, false);
								termCards[id].out = msg.output || "";
								card.querySelector(".tresult").textContent = (msg.output || "").slice(-8000);
								termDone(card, { ok: true, exitCode: msg.exitCode, cancelled: msg.cancelled, truncated: msg.truncated, fullOutputPath: msg.fullOutputPath });
							}
						} catch (err) {
							append(el("div", "note error", `Couldn't draw one message: ${esc(String((err && err.message) || err))}`));
						}
					}
				} finally {
					replaying = false;
				}
				if (m.note !== "") append(el("div", "note center", m.note || "Resumed"));
				log.scrollTop = log.scrollHeight;
				break;
			}
			case "exit": {
				clearLiveState();
				const note = el("div", "note error", "Pi stopped." + (m.info.error ? ` ${esc(m.info.error)}` : "") + (m.info.stderr ? `<pre>${esc(m.info.stderr.slice(-1500))}</pre>` : ""));
				const again = el("button", "link", "Restart Pi on this chat");
				again.onclick = () => { again.disabled = true; vscode.postMessage({ kind: "restartPi" }); };
				note.appendChild(again);
				append(note);
				break;
			}
		}
	});
	vscode.postMessage({ kind: "ready" });
	input.focus();
})();
