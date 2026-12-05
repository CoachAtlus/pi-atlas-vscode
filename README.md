# Pi Atlas

**The [Pi coding agent](https://pi.dev), in VS Code.** Chats open in editor tabs, your saved Pi sessions sit in a sidebar, and everything Pi is doing stays visible without filling the chat. It runs stock Pi underneath, nothing patched.

I built it to move from Cursor to Pi without working in a terminal. It covers the basics I care about and is easy to extend. Sharing it as it is.

![Pi Atlas while Pi works: saved chats on the left, chat tabs across the top, and a chat with a folded tool call, a terminal card for npm test, and the activity panel showing two sub-agents and a build running, each with Stop](docs/screenshots/working.png)

*While Pi works: two sub-agents and a build run in the panel above the message box, each with its current step and a Stop button. The tab and the sidebar show the chat as working; another chat finished while you were away (blue).*

![A finished chat: the edited file's diff open under "Changed 1 file", and the model, effort, cost and context ring under the message box](docs/screenshots/done.png)

*When it's done: each edit's diff, one click away. Screenshots use a made-up sample project; the tab strip is drawn around the extension's real views.*

## Install

You need **VS Code**, **Node.js** (on your PATH) and **Pi**.

1. **Install Pi and sign it in** to a model provider:
   ```bash
   npm install -g @earendil-works/pi-coding-agent
   pi          # follow /login, then exit
   ```
2. **Build the extension** from this repo:
   ```bash
   git clone https://github.com/CoachAtlus/pi-atlas-vscode && cd pi-atlas-vscode
   npm install
   npx vsce package --allow-missing-repository --no-rewrite-relative-links -o pi-atlas.vsix
   ```
3. **Install it:** `code --install-extension pi-atlas.vsix`, or in VS Code go to Extensions, then **⋯**, then **Install from VSIX…**. Then run **Developer: Reload Window**.

Open a folder, click the **π** icon in the activity bar, and choose **New chat** (or press **Ctrl+Alt+N**).

If the extension can't find Pi (some nvm, volta or Mac setups), set `piAtlas.cliPath` to Pi's `cli.js`.

## Features

**Chats**
- One editor tab per chat, each with its own Pi process. Tabs reopen after a reload and resume their session.
- Titles name themselves after the first reply. Rename from the tab's right-click menu or the ✎ in the chat.
- Under the message box: attach files or paste images, a model menu with search, an effort bar, session cost, and a context ring (click it for Compact and Pi's auto-compact switch).
- The message box hint follows what's happening, and after each reply suggests a likely next message (Tab to use it).
- While Pi works, Enter steers it and Alt+Enter queues a follow-up. Waiting messages show as a card with **Send now**. Esc stops.
- `!command` runs a terminal command in the chat; `!!command` keeps its output from the model. `/` lists Pi's commands and skills.
- Hover a message to copy it, edit it in place, or fork the chat from it into a new tab. Both use Pi's own fork, so the original is kept.
- Copy buttons on replies and code blocks. Export a chat as HTML.

**Seeing what Pi does**
- Tool calls fold into one line ("✓ 3 tools · read, edit, bash"). Expand for each call's input and output, with Copy and Open in an editor tab.
- A **Changed** list under each fold names every edited file with its +/− count; click a file for its diff.
- Anything running more than 5 seconds shows as one pill above the message box. Click it for a panel with a short label per item (tests, a git command, a sub-agent), its output on request, and one action each: **Stop**, **Cancel** or **Hide**. Rows say "Stopped" or "Cancelled" only once Pi confirms.
- Calls to other agents' CLIs (Claude Code, Codex, Gemini, Pi) are tagged. Sub-agents (via a subagent extension for Pi) show each one's current step, turn and cost.
- The chat follows new output unless you scroll up; a **Latest** button brings you back.

**Sessions sidebar**
- New chat, and search over titles and the words inside chats.
- Sessions grouped Today / Yesterday / Previous 7 days / Older, with right-click to rename or move to the Recycle Bin.
- Status follows the usual conventions, the same in the sidebar, the chat and the tab title: a spinning ring while working (the only thing that moves), orange when Pi needs you (a question or a permission), a blue dot when a chat finished while you were away, a grey ring for an open chat, a small grey dot for saved history, red for an error. The selected chat is highlighted separately.

## Settings

| Setting | Default | |
|---|---|---|
| `piAtlas.autoTitle` | `true` | Name a chat with a short summary after its first reply (one small extra model call). |
| `piAtlas.suggestNext` | `true` | Suggest a next message after each reply (one small extra model call per reply). |
| `piAtlas.cliPath` | found automatically | Path to Pi's `cli.js`. Machine setting only. |
| `piAtlas.extraArgs` | `[]` | Extra Pi arguments, e.g. `["-e", "<path to a Pi extension>"]`. Machine setting only. |

## Good to know

- **Pi runs tools, including shell commands, without asking first.** That's Pi's design; see its `docs/security.md`. Treat it like any coding agent with shell access.
- Pi sends your messages and files to the model provider you sign it into. The two optional extras above (`autoTitle`, `suggestNext`) each send a short excerpt of the chat again. Turn them off if that matters to you.
- Transcripts are plain files in Pi's sessions folder (`~/.pi/agent/sessions/`). The sidebar reads only that folder.
- The extension runs only in trusted workspaces, starts Pi by absolute path with no shell, and opens only local files.

## Status

A personal proof of concept, used daily on Windows. Most features have been used against real Pi. The activity panel's sub-agent and cancel paths were tested with simulated Pi events, so expect rough edges there. See [CHANGELOG.md](CHANGELOG.md).

## Develop

Plain JavaScript, no build step: `extension.js` (chat tabs), `sessions.js` (sidebar), `pi-process.js` (starting Pi, reading its output), `media/` (the two webviews). Checks and previews live in `test/`:

```bash
node test/paths-check.js                          # which session paths may be touched
node test/fork-match-check.js                     # how edit and fork pick a message
node test/sessions-check.js <workspace folder>    # what the sidebar lists (read-only)
python -I test/build-replay.py tab                # UI preview from the extension's markup
python -m http.server 8765                        # then open /test/replay.html?fx=demo
```

Scripts that resume a session work on a copy and never write to the original. `test/record-demo.js` and `test/record-session.js` record a new Pi session; point them at a throwaway folder.

## License

[MIT](LICENSE). Ideas and small adapted pieces from other MIT-licensed Pi extensions, and VS Code's codicons (CC BY 4.0), are credited in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
