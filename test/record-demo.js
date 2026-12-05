// Records a neutral demo session (no Pi session file is saved) for screenshots.
// Usage: node test/record-demo.js <demo project folder>
"use strict";
const fs = require("fs"), path = require("path");
const { PiProcess } = require("../pi-process");
const cwd = process.argv[2];
const out = path.join(__dirname, "fixtures", "demo.jsonl");
const lines = [];
const pi = new PiProcess({ cwd, extraArgs: ["--no-session"] });
pi.on("record", (r) => lines.push({ kind: "record", rec: r }));
(async () => {
	const [state, models, stats, levels, cmds] = await Promise.all(["get_state", "get_available_models", "get_session_stats", "get_available_thinking_levels", "get_commands"].map((t) => pi.request(t)));
	lines.push({ kind: "models", models: (models.data?.models || []).slice(0, 20) });
	lines.push({ kind: "commands", commands: [] });
	lines.push({ kind: "state", state: state.data, stats: stats.data, levels: levels.data?.levels || ["off"], cwd: "~/projects/shopping-list" });
	const settled = new Promise((res) => pi.on("record", (r) => r.type === "agent_settled" && res(r)));
	await pi.request("prompt", { message: "The item count in list.js looks wrong. Find the bug, fix it, run the file to check, and tell me what was wrong in two short bullets." });
	await settled;
	const stats2 = await pi.request("get_session_stats");
	lines.push({ kind: "state", state: (await pi.request("get_state")).data, stats: stats2.data, levels: levels.data?.levels || ["off"], cwd: "~/projects/shopping-list" });
	fs.writeFileSync(out, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	const types = {};
	for (const l of lines) if (l.kind === "record") types[l.rec.type] = (types[l.rec.type] || 0) + 1;
	console.log("tools:", types.tool_execution_end || 0, "| cost:", stats2.data?.cost, "| wrote", out);
	pi.dispose();
	setTimeout(() => process.exit(0), 4500);
})();
