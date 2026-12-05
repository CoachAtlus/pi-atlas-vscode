// Full-text search the way the sidebar does it, read-only. Usage: node test/search-check.js <workspace folder> <query>
"use strict";
const Module = require("module"), orig = Module._load;
Module._load = function (req, ...rest) { return req === "vscode" ? {} : orig.call(this, req, ...rest); };
const { listSessions, searchSessions } = require("../sessions");
const [folder, query] = process.argv.slice(2);
console.log("sessions listed:", listSessions([folder]).length);
const t0 = Date.now();
const hits = searchSessions([folder], query);
console.log(Object.keys(hits).length, "hits in", Date.now() - t0, "ms");
for (const v of Object.values(hits).slice(0, 3)) console.log("  " + v.before + "[" + v.match + "]" + v.after);
const t1 = Date.now();
searchSessions([folder], query);
console.log("again (cached):", Date.now() - t1, "ms");
