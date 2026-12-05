// Checks what tab restore relies on: Pi resumes a session file, returns its messages, and keeps a name.
// Usage: node test/resume-check.js <session.jsonl> <cwd>
"use strict";
const { PiProcess } = require("../pi-process");
const fs = require("fs"), os = require("os"), path = require("path");
const [original, cwd] = process.argv.slice(2);
// Work on a copy: renaming writes to the session file, and the original may be a real chat.
const file = path.join(os.tmpdir(), `pi-resume-check-${Date.now()}.jsonl`);
fs.copyFileSync(original, file);
(async () => {
	const pi = new PiProcess({ cwd, extraArgs: ["--session", file] });
	const st = await pi.request("get_state");
	const same = (a, b) => require("path").resolve(a || "").toLowerCase() === require("path").resolve(b || "").toLowerCase();
	console.log("resumed file matches:", same(st.data?.sessionFile, file), "| name before:", st.data?.sessionName);
	const msgs = await pi.request("get_messages");
	console.log("messages:", msgs.data?.messages?.map((m) => m.role).join(","));
	const nm = await pi.request("set_session_name", { name: "Run ls and read AGENTS.md" });
	console.log("set name:", nm.success, "| name after:", (await pi.request("get_state")).data?.sessionName);
	pi.dispose();
})();
