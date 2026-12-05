(async () => {
  // ?fx=demo replays fixtures/demo.jsonl (test/record-demo.js) instead of the default recording.
  const fx = new URLSearchParams(location.search).get("fx") || "session";
  const text = await (await fetch(`fixtures/${fx}.jsonl`)).text();
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  const post = (m) => window.postMessage(m, "*");
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  post({ kind: "status", status: "idle" });
  if (location.hash === "#saved") {
    // A real saved session (test/history-check.js writes it), drawn the way a reopened tab draws it.
    for (const l of lines) if (l.kind !== "record") post(l);
    const saved = JSON.parse((await (await fetch("fixtures/history.jsonl")).text()).trim());
    post(saved);
    window.replayDone = true;
    return;
  }
  if (location.hash === "#history") {
    // Same path as a tab reopened after a reload: the whole conversation arrives as Pi's saved messages.
    const msgs = lines.filter((l) => l.kind === "record" && l.rec.type === "message_end").map((l) => l.rec.message);
    for (const l of lines) if (l.kind !== "record") post(l);
    post({ kind: "history", messages: msgs });
    window.replayDone = true;
    return;
  }
  for (const l of lines) {
    if (l.kind === "record") {
      const r = l.rec;
      if (r.type === "agent_start") post({ kind: "status", status: "working" });
      if (r.type === "message_update" && r.assistantMessageEvent.type === "thinking_delta") post({ kind: "status", status: "thinking" });
      if (r.type === "message_update" && r.assistantMessageEvent.type === "text_delta") post({ kind: "status", status: "responding" });
      if (r.type === "tool_execution_start") post({ kind: "status", status: "tool", detail: r.toolName });
      if (r.type === "agent_settled") post({ kind: "status", status: "done" });
    }
    post(l);
    await wait(10);
  }
  if (location.hash === "#question") {
    post({ kind: "status", status: "question", detail: "write: notes.md" });
    post({ kind: "record", rec: { type: "extension_ui_request", id: "q1", method: "select", title: "write: notes.md", options: ["Allow", "Allow all edits this session", "Deny"] } });
  }
  window.replayDone = true;
})();
