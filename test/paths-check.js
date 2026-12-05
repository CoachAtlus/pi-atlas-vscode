// Which paths the extension will touch as Pi sessions: only .jsonl files inside Pi's sessions folder.
// Usage: node test/paths-check.js   (reads nothing; checks strings only)
"use strict";
const Module = require("module"), orig = Module._load;
Module._load = function (req, ...rest) { return req === "vscode" ? {} : orig.call(this, req, ...rest); };
const path = require("path");
const { inSessionsRoot, sessionTitle, SESSIONS_ROOT } = require("../sessions");
const inside = path.join(SESSIONS_ROOT, "x", "a.jsonl");
const cases = [
	[inside, true],
	["\\\\evil\\share\\a.jsonl", false],
	["//evil/share/a.jsonl", false],
	["\\\\?\\UNC\\evil\\share\\a.jsonl", false],
	["C:\\Windows\\a.jsonl", false],
	[path.join(SESSIONS_ROOT, "..", "a.jsonl"), false],
	[inside.replace(".jsonl", ".txt"), false],
	["relative\\a.jsonl", false],
];
let bad = 0;
for (const [p, want] of cases) {
	const got = inSessionsRoot(p);
	if (got !== want) bad++;
	console.log(got === want ? "ok  " : "FAIL", got ? "allow " : "refuse", p);
}
console.log("title for a network parent:", sessionTitle("\\\\evil\\share\\a.jsonl"));
console.log(bad ? `${bad} failed` : "all passed");
