// Checks how Edit / Fork pick the message to branch from (the cases from the security handoff).
// Usage: node test/fork-match-check.js   (no Pi, no files)
"use strict";
const Module = require("module"), orig = Module._load;
Module._load = function (req, ...rest) {
	if (req === "vscode") return { workspace: { getConfiguration: () => ({ get: () => undefined }) }, window: {}, Uri: {}, ViewColumn: {}, StatusBarAlignment: {}, ThemeColor: class {}, ThemeIcon: class {}, EventEmitter: class { constructor() { this.event = () => {}; } } };
	return orig.call(this, req, ...rest);
};
const src = require("fs").readFileSync(require("path").join(__dirname, "..", "extension.js"), "utf8");
const m = src.match(/\tfindUserEntry\(list, index, text, shown\) \{[\s\S]*?\r?\n\t\}\r?\n/);
if (!m) throw new Error("findUserEntry not found in extension.js");
const findUserEntry = new Function(`return function ${m[0].trim()}`)();
const list = [{ text: "continue", entryId: "old" }, { text: "middle", entryId: "m" }, { text: "continue", entryId: "recent" }];
const cases = [
	["compacted screen, first visible 'continue' (index 0, 1 shown)", [list, 0, "continue", 1], undefined],
	["full screen, third message (index 2, 3 shown)", [list, 2, "continue", 3], "recent"],
	["full screen, first message (index 0, 3 shown)", [list, 0, "continue", 3], "old"],
	["unique text after compaction", [list, 0, "middle", 1], "m"],
	["text not in Pi's list", [list, 0, "nope", 3], undefined],
	["position matches count but text differs", [list, 1, "continue", 3], undefined],
];
let bad = 0;
for (const [name, args, want] of cases) {
	const r = findUserEntry(...args);
	const got = r.entry && r.entry.entryId;
	if (got !== want) bad++;
	console.log(got === want ? "ok  " : "FAIL", name, "->", got || `refused (${r.why})`);
}
console.log(bad ? `${bad} failed` : "all passed");
