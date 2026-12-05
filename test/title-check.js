// One live title call, the way summarizeTitle() makes it. Usage: node test/title-check.js
"use strict";
const { runOnce } = require("../pi-process");
const input = "User:\nthe item count in list.js looks wrong, can you find the bug?\n\nAssistant:\nThe filter counts finished items instead of unfinished ones; changing it to !item.done fixes the count...";
(async () => {
	const t0 = Date.now();
	const out = await runOnce({ cwd: process.cwd(), provider: "openai-codex", model: "gpt-6.1-sol", prompt: "Write a title of 3 to 6 words for the chat on stdin, like a good email subject: what it is about, not how it starts. Plain words, no quotes, no ending period. Reply with the title only.", input });
	console.log(JSON.stringify(out), `${((Date.now() - t0) / 1000).toFixed(1)}s`);
})();
