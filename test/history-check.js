// Resumes a COPY of a saved session, saves its messages as a #history fixture for the preview,
// and tries export_html. Never touches the original file.
// Usage: node test/history-check.js <session.jsonl> <cwd>
"use strict";
const fs = require("fs"), os = require("os"), path = require("path");
const { PiProcess } = require("../pi-process");
const [original, cwd] = process.argv.slice(2);
const copy = path.join(os.tmpdir(), `pi-history-check-${Date.now()}.jsonl`);
fs.copyFileSync(original, copy);
(async () => {
	const pi = new PiProcess({ cwd, extraArgs: ["--session", copy] });
	const msgs = await pi.request("get_messages");
	const list = msgs.data?.messages || [];
	const diffs = list.filter((m) => m.role === "toolResult" && m.details && typeof m.details.diff === "string").length;
	console.log("messages:", list.length, "| edit results with a diff:", diffs);
	const out = path.join(__dirname, "fixtures", "history.jsonl");
	fs.writeFileSync(out, JSON.stringify({ kind: "history", messages: list }) + "\n");
	const htmlOut = path.join(os.tmpdir(), `pi-export-check-${Date.now()}.html`);
	const ex = await pi.request("export_html", { outputPath: htmlOut });
	console.log("export_html:", ex.success, ex.data?.path, fs.existsSync(htmlOut) ? `${fs.statSync(htmlOut).size} bytes` : "(no file)", ex.error || "");
	pi.dispose();
	setTimeout(() => { try { fs.unlinkSync(copy); fs.unlinkSync(htmlOut); } catch {} process.exit(0); }, 4500);
})();
