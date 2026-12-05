// Builds test/sessions-dark.html and test/sessions-light.html: the Sessions view's real markup, CSS and script, fed a fake list.
// Usage: node test/build-sessions-preview.js   then open /test/sessions-frame.html (a page's URL takes #empty, #q=text, #menu or #clicks; see the script at the end)
"use strict";
const fs = require("fs");
const path = require("path");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, ...rest) {
	return req === "vscode" ? {} : orig.call(this, req, ...rest);
};
const { viewBody } = require("../sessions");

const row = (title, age, dot = "", active = false, unread = false) => ({ file: `C:/fake/${title}.jsonl`, cwd: "C:/fake", title, age, dot, active, unread, tip: `${title}\n3 messages` });
const groups = [
	// Made-up titles: these previews end up in screenshots and demos.
	{ name: "Today", rows: [row("Fix shopping list item count", "now", "busy", true), row("Allow the write to notes.md?", "4m", "ask"), row("Summarize the onboarding doc", "55m", "unread", false, true), row("Rename config options", "1h", "openidle"), row("Draft release notes for v2", "3h"), row("Model call failed on retry", "5h", "err")] },
	{ name: "Yesterday", rows: [row("Add tests for date parsing", "1d"), row("/review-pr 142", "1d")] },
	{ name: "Previous 7 days", rows: [row("Compare two CSV exports", "2d"), row("Clean up unused imports", "4d"), row("Explain the build pipeline", "5d")] },
	{ name: "Older", rows: [row("Set up the project README", "40d"), row("First chat", "68d")] },
];

for (const theme of ["dark", "light"]) {
	const css = fs.readFileSync(path.join(__dirname, `theme-${theme}.css`), "utf8");
	const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<link rel="stylesheet" href="../media/codicons/codicon.css"><link rel="stylesheet" href="../media/sessions.css">
<style>${css}body{background:var(--vscode-sideBar-background)}</style></head>
<body>
${viewBody("Ctrl+Alt+N")}
<script>window.sent=[];window.acquireVsCodeApi=()=>({postMessage:(m)=>window.sent.push(m),getState:()=>null,setState:()=>{}});</script>
<script src="../media/sessions.js"></script>
<script>
const h=location.hash, rows=()=>document.querySelectorAll(".session");
window.postMessage({kind:"sessions",groups:h==="#empty"?[]:${JSON.stringify(groups)}},"*");
setTimeout(()=>{ // #q=text types in the search box, #menu opens a row's menu, #clicks runs every action and records what was sent
  if(h.startsWith("#q=")){const q=document.getElementById("q");q.value=decodeURIComponent(h.slice(3));q.dispatchEvent(new Event("input"));q.focus();}
  if(h==="#menu")rows()[3].dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:120,clientY:230}));
  if(h==="#clicks"){
    rows()[1].click();
    rows()[2].querySelector(".more").click();document.querySelector("#menu [data-act=rename]").click();
    rows()[4].dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:60,clientY:200}));document.querySelector("#menu [data-act=trash]").click();
    document.getElementById("new").click();
    document.body.dataset.sent=JSON.stringify(window.sent);
  }
},50);
</script>
</body></html>`;
	fs.writeFileSync(path.join(__dirname, `sessions-${theme}.html`), html);
}
console.log("wrote sessions-dark.html, sessions-light.html");
