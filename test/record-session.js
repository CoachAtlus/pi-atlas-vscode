// Drives pi-process.js the way extension.js does and records every record Pi sends.
// Output: test/fixtures/session.jsonl, replayed by test/replay.html to check the UI.
// Usage: node test/record-session.js "<cwd>"
"use strict";
const fs = require("fs");
const path = require("path");
const { PiProcess } = require("../pi-process");

const cwd = process.argv[2] || process.cwd();
const out = path.join(__dirname, "fixtures", "session.jsonl");
fs.mkdirSync(path.dirname(out), { recursive: true });
const lines = [];
const pi = new PiProcess({ cwd });
const t0 = Date.now();
pi.on("record", (r) => lines.push({ kind: "record", rec: r }));
pi.on("exit", (i) => console.log("exit", i.code, i.error || "", (i.stderr || "").slice(-300)));

(async () => {
	const [state, models, stats, levels, cmds] = await Promise.all(
		["get_state", "get_available_models", "get_session_stats", "get_available_thinking_levels", "get_commands"].map((t) => pi.request(t)),
	);
	console.log("state ok:", state.success, "model:", state.data?.model?.provider + "/" + state.data?.model?.id, "thinking:", state.data?.thinkingLevel);
	console.log("models:", models.data?.models?.length, "| levels:", levels.data?.levels?.join(","), "| commands:", cmds.data?.commands?.length);
	console.log("context:", JSON.stringify(stats.data?.contextUsage), "cost:", stats.data?.cost);
	lines.push({ kind: "models", models: (models.data?.models || []).slice(0, 40) });
	lines.push({ kind: "commands", commands: cmds.data?.commands || [] });
	lines.push({ kind: "state", state: state.data, stats: stats.data, levels: levels.data?.levels || ["off"], cwd });

	const settled = new Promise((res) => pi.on("record", (r) => r.type === "agent_settled" && res(r)));
	const p = await pi.request("prompt", {
		message: "Run `ls` in the current folder with bash, then read the first 5 lines of AGENTS.md, then reply with a 3-item bulleted list of what you found plus one short markdown table (2 rows). Keep it brief.",
	});
	console.log("prompt:", p.success, p.data?.disposition);
	const s = await settled;
	console.log("settled after", ((Date.now() - t0) / 1000).toFixed(1), "s, aborted:", s.aborted);
	const stats2 = await pi.request("get_session_stats");
	console.log("context after:", JSON.stringify(stats2.data?.contextUsage), "cost:", stats2.data?.cost);
	lines.push({ kind: "state", state: (await pi.request("get_state")).data, stats: stats2.data, levels: levels.data?.levels || ["off"], cwd });
	const types = {};
	for (const l of lines) if (l.kind === "record") types[l.rec.type] = (types[l.rec.type] || 0) + 1;
	console.log("record types:", JSON.stringify(types));
	fs.writeFileSync(out, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	console.log("wrote", out, lines.length, "lines");
	pi.dispose();
})();
