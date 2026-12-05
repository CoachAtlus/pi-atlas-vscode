// Webview side of the Sessions view. Draws the list the extension sends; sends clicks back.
(function () {
	"use strict";
	const vscode = acquireVsCodeApi();
	const $ = (id) => document.getElementById(id);
	const list = $("list"), q = $("q"), menu = $("menu");
	let groups = null; // null until the first list arrives
	let menuFor = null; // {row, el} the open menu belongs to

	function el(tag, cls, text) {
		const e = document.createElement(tag);
		if (cls) e.className = cls;
		if (text !== undefined) e.textContent = text;
		return e;
	}

	function sessionRow(r) {
		const row = el("div", "row session" + (r.active ? " active" : "") + (r.unread ? " unread" : ""));
		row.tabIndex = 0;
		row.setAttribute("role", "button");
		row.title = r.tip;
		const more = el("button", "more codicon codicon-ellipsis");
		more.title = "Rename or delete";
		more.tabIndex = -1;
		const title = el("span", "t", r.title);
		if (r.fork) title.prepend(el("i", "codicon codicon-repo-forked fork"));
		const dot = el("span", "dot " + r.dot);
		dot.title = r.dotText || "";
		row.append(dot, title, el("span", "age", r.age), more);
		row.onclick = (e) => {
			if (e.target !== more) return vscode.postMessage({ kind: "open", file: r.file, cwd: r.cwd });
			const box = more.getBoundingClientRect();
			openMenu(r, row, box.right, box.bottom + 2, true);
		};
		row.oncontextmenu = (e) => {
			e.preventDefault();
			const box = row.getBoundingClientRect();
			// The menu key gives no pointer position: open under the row instead.
			if (e.clientX || e.clientY) openMenu(r, row, e.clientX, e.clientY);
			else openMenu(r, row, box.left + 24, box.bottom);
		};
		row.onkeydown = (e) => {
			if (e.target === row && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); row.click(); }
		};
		return row;
	}

	function render() {
		if (!groups) return;
		const needle = q.value.trim().toLowerCase();
		const scroll = list.scrollTop;
		closeMenu();
		list.textContent = "";
		// A row matches by title, or by the words in the chat (the extension searches the transcripts).
		const hits = needle && contentHits.q === needle ? contentHits.hits : {};
		for (const g of groups) {
			const rows = g.rows.filter((r) => !needle || r.title.toLowerCase().includes(needle) || hits[r.file]);
			if (!rows.length) continue;
			list.append(el("div", "group", g.name));
			for (const r of rows) {
				list.append(sessionRow(r));
				const h = hits[r.file];
				if (h && !r.title.toLowerCase().includes(needle)) {
					const snip = el("div", "snip");
					snip.append(h.before, el("mark", "", h.match), h.after);
					list.append(snip);
				}
			}
		}
		if (!list.firstChild) list.append(el("div", "empty", needle ? "No sessions match." : "No Pi sessions in this workspace yet."));
		list.scrollTop = scroll;
	}

	// ---------- row menu: Rename, Move to Recycle Bin ----------
	function openMenu(r, row, x, y, alignRight) {
		closeMenu();
		menuFor = { r, row };
		row.classList.add("menu-open");
		menu.hidden = false;
		const w = menu.offsetWidth, h = menu.offsetHeight;
		if (alignRight) x -= w;
		menu.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + "px";
		menu.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + "px";
		menu.focus(); // arrows then walk the items
	}
	function closeMenu() {
		if (!menuFor) return;
		menuFor.row.classList.remove("menu-open");
		menuFor = null;
		menu.hidden = true;
	}
	menu.onclick = (e) => {
		const act = e.target.dataset.act;
		if (act && menuFor) vscode.postMessage({ kind: act, file: menuFor.r.file, label: menuFor.r.title });
		closeMenu();
	};
	menu.oncontextmenu = (e) => e.preventDefault();
	document.addEventListener("mousedown", (e) => { if (!menu.contains(e.target)) closeMenu(); });
	window.addEventListener("blur", closeMenu);
	list.addEventListener("scroll", closeMenu);

	// ---------- keyboard: arrows walk the rows (and the menu), Escape closes the menu or clears the search ----------
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			if (menuFor) { const row = menuFor.row; closeMenu(); row.focus(); }
			else if (q.value) { q.value = ""; onSearch(); }
			return;
		}
		if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
		const stops = menuFor ? [...menu.querySelectorAll("button")] : [$("new"), q, ...list.querySelectorAll(".session")];
		const i = stops.indexOf(document.activeElement);
		const next = i < 0 ? menuFor && stops[0] : stops[i + (e.key === "ArrowDown" ? 1 : -1)];
		if (next) { e.preventDefault(); next.focus(); }
	});

	let contentHits = { q: "", hits: {} }, searchTimer;
	function onSearch() {
		vscode.setState({ q: q.value });
		render(); // titles match at once; chat text follows a moment later
		clearTimeout(searchTimer);
		const needle = q.value.trim().toLowerCase();
		if (needle.length >= 2) searchTimer = setTimeout(() => vscode.postMessage({ kind: "search", q: needle }), 200);
	}
	q.value = (vscode.getState() || {}).q || "";
	q.addEventListener("input", onSearch);
	$("new").onclick = () => vscode.postMessage({ kind: "new" });

	window.addEventListener("message", (ev) => {
		if (ev.data.kind === "searchResults") {
			if (ev.data.q === q.value.trim().toLowerCase()) { contentHits = { q: ev.data.q, hits: ev.data.hits || {} }; render(); }
			return;
		}
		if (ev.data.kind !== "sessions") return;
		// A redraw drops the open menu and focus, so skip the ones that change nothing (the once-a-minute tick, mostly).
		const same = JSON.stringify(ev.data.groups) === JSON.stringify(groups);
		groups = ev.data.groups;
		if (!same) render();
	});
	vscode.postMessage({ kind: "ready" });
})();
