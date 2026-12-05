// One live next-message suggestion, the way suggestNext() makes it. Usage: node test/suggest-check.js
"use strict";
const { runOnce } = require("../pi-process");
const input = "User:\nthe item count in list.js looks wrong, can you find the bug?\n\nAssistant:\nFixed: the filter counted finished items; it now uses !item.done. Want me to add a test for the empty list too?";
(async () => {
	const t0 = Date.now();
	const out = await runOnce({ cwd: process.cwd(), provider: "openai-codex", model: "gpt-6.1-sol", prompt: "From the chat on stdin, write the user's most likely next message to the assistant, in the user's voice: short (under 12 words), specific to this chat, no quotes. If the assistant asked the user something, answer it. Reply with the message only.", input });
	console.log(JSON.stringify(out), `${((Date.now() - t0) / 1000).toFixed(1)}s`);
})();
