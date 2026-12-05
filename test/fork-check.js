// Checks Pi's fork the way forkAt() uses it, on a COPY of a session, with new sessions kept in a temp folder.
// Usage: node test/fork-check.js <session.jsonl> <cwd>
"use strict";
const fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto");
const { PiProcess } = require("../pi-process");
// The fork lands in a temp folder, which the extension's own reader rightly refuses (it reads only Pi's sessions
// folder), so read the fork's header and name directly here.
function readHeader(file) {
	const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
	return { parent: lines[0] && lines[0].parentSession, name: lines.filter((r) => r.type === "session_info").map((r) => r.name).pop() };
}
const [original, cwd] = process.argv.slice(2);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-check-"));
const copy = path.join(dir, "original.jsonl");
fs.copyFileSync(original, copy);
const hash = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex").slice(0, 12);
const before = hash(copy);
(async () => {
	const pi = new PiProcess({ cwd, extraArgs: ["--session", copy, "--session-dir", dir] });
	const list = (await pi.request("get_fork_messages")).data?.messages || [];
	const all = (await pi.request("get_messages")).data?.messages || [];
	console.log("user messages to fork from:", list.length, "| messages before:", all.length);
	const pick = list[Math.min(1, list.length - 1)];
	const res = await pi.request("fork", { entryId: pick.entryId });
	console.log("fork:", res.success, "| text returned matches:", res.data?.text === pick.text);
	await pi.request("set_session_name", { name: "Fork: test" });
	const st = (await pi.request("get_state")).data;
	const after = (await pi.request("get_messages")).data?.messages || [];
	console.log("now on a new file:", path.resolve(st.sessionFile) !== path.resolve(copy), "| messages after:", after.length);
	pi.dispose();
	setTimeout(() => {
		const info = fs.existsSync(st.sessionFile) ? readHeader(st.sessionFile) : undefined;
		console.log("fork file exists:", !!info, "| records parent:", info && path.resolve(info.parent || "") === path.resolve(copy), "| name:", info?.name);
		console.log("original unchanged:", hash(copy) === before);
		fs.rmSync(dir, { recursive: true, force: true });
		process.exit(0);
	}, 4500);
})();
