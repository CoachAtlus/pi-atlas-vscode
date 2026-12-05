# Changelog

## 1.0.0
First version for sharing. From a final production-readiness review:
- "Cancelled" now appears only for a cancel this panel asked for, so another extension's notification can't mark a running sub-agent cancelled. A cancel with no confirmation after 20 seconds says so and brings the Cancel button back; a rejected direct cancel is reported on the row.
- Every stop (the top Stop button, Esc, a row's Stop, Stop all) shows "Stopping…" then "Stopped"; an intentional stop no longer shows as "Failed".
- Dragging the scrollbar or Page Up now stops the chat from following; scrolling inside an output box doesn't.
- New session, Restart and Pi stopping clear ended rows and extension status text.
- Tabs restored after a reload reopen only session files inside Pi's sessions folder; only commands registered by a Pi extension are used for direct cancel.
- Rename a chat from its tab's right-click menu or the pencil in its top bar (0.18.1).
- One status system everywhere, following common conventions (Cursor, Codex, VS Code): a spinning blue ring for working, in the sidebar, the chat header, tool rows and the activity pill; orange for "needs you" (a question or a permission); a blue dot for finished and unread; grey for open, stopped (a square) or closed; red for errors. Only working moves, and it stops for reduced motion. Tab titles use plain marks: ⟳ working, ◆ needs you, ✓ done, ✕ error, ■ stopped. Activity rows no longer colour-code by kind.

## 0.18.0
- Sidebar: selection is a row highlight with a left bar, separate from the status dot. Dots: pulsing blue = working, amber diamond = needs your answer, green = finished while you were away (bold title), blue ring = open and idle, small grey = closed, red = error. Each dot has a tooltip.
- The chat follows new output unless you scroll up; a "Latest" button appears while you're scrolled up and more arrives. Sending brings you back to the bottom. (Smooth scrolling made the old check lose its place.)
- The message box grows with a short animation as you type, up to about ten lines.

## 0.17.0
- From a final review sweep: file links check the resolved path (no `/\server` bypass); session-file working folders must be local; linked folders are checked from the sessions root down; `taskkill` by full path; the RPC reader no longer recopies long lines; tool calls redraw after Restart or a failed edit; stale suggestions and "needs you" fixed; question timeouts honoured; a fork tab can't be renamed or trashed mid-setup; one bad message can't stop a chat from drawing.
- Activity panel: short labels ("Running tests", "git push", "Terminal running") instead of raw commands; expand for Output, with the raw command behind "Show command". Stop and Cancel update the row in place: "Stopping…" or "Cancelling…", then "Stopped" or "Cancelled" only once Pi confirms; a genuine failure shows in red and stays longer.
- Sub-agent Cancel uses a `/subagent-cancel` command when the subagent add-on provides one (no chat message, no model turn); otherwise it asks Pi in the chat as before.

## 0.16.0
- Security (from an independent review run in Pi): session files are read only inside Pi's sessions folder and never through a symlink or junction, so a crafted fork header can't make the sidebar read a network path; export writes only where you choose (no fallback to Pi's default location) and the save dialog starts in your home folder; a fork tab accepts no input until the fork exists.
- Fork and edit pick a message by position only when the screen matches Pi's list exactly, otherwise by unique text, and refuse an ambiguous repeated message instead of guessing.
- The message box hint follows what's happening (working, a question open, Pi stopped, an empty chat) and, after a reply, shows a suggested next message that Tab fills in (setting `piAtlas.suggestNext`).

## 0.15.0
Fixes from a code and security review.
- Security: Node is started by absolute path and Pi never through a shell, so a project folder can't plant a `node.exe` or `pi.cmd`, and session paths can't be read as commands. Only files inside Pi's sessions folder can be opened, renamed or trashed. Job ids are checked before they become a prompt. File links open local files only.
- Fixes: finished background sub-agents no longer reappear after a reload; queued text is added to, not dropped from, the message box; a failed fork closes its tab instead of leaving it on the original chat; a failed edit restores the chat; edits match the right message after compaction; a new session, a redraw or Pi stopping clears the pill, waiting cards and open questions; "needs you" stays while a second question is open; a lone table divider no longer stops a chat from drawing.
- Added: Restart Pi after it stops; Stop works on a `!` command at once; waiting messages share one card; Edit and Fork say why they're unavailable while Pi works; Trash checks for an open tab before asking.

## 0.14.0
Activity pill with a panel; one clear action per item (Stop, Cancel, Hide); Stop all.

## 0.13.0
Sub-agent progress; waiting-message cards with Send now and Cancel; clickable activity rows.

## 0.12.0
"Changed" list of edited files under each tool fold.

## 0.11.0
`!` terminal, copy buttons, IN/OUT tool views, background-process tracking.

## 0.1.0 to 0.10.0
Chat tabs over Pi's RPC mode; sessions sidebar with search; summary titles; folded tool calls and diffs; edit and fork; model menu, effort bar, context ring; HTML export; auto-retry.
