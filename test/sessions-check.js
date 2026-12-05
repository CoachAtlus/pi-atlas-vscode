// Lists sessions the way the Sessions view does (read-only), with a stub for the vscode module.
// Usage: node test/sessions-check.js <workspace folder>
"use strict";
const Module = require("module");
const orig = Module._load;
Module._load = function (req, ...rest) {
	return req === "vscode" ? {} : orig.call(this, req, ...rest);
};
const { sessionGroups } = require("../sessions");
const t0 = Date.now();
for (const g of sessionGroups([process.argv[2]], new Map())) {
	console.log(`${g.name} (${g.rows.length})`);
	for (const r of g.rows) console.log(`   ${r.title}  ·  ${r.age}`);
}
console.log(`listed in ${Date.now() - t0} ms`);
