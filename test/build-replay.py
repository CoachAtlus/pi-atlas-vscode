"""Builds test/replay.html from the markup in extension.js, so the preview matches the extension.
Usage: python -I test/build-replay.py [side|tab] [light]"""
import re, sys, os
here = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(here, "..", "extension.js"), encoding="utf8").read()
body = src.split('<body class="${this.host.kind}">', 1)[1].split("<script nonce", 1)[0]
kind = sys.argv[1] if len(sys.argv) > 1 else "side"
light = len(sys.argv) > 2 and sys.argv[2] == "light"
theme = open(os.path.join(here, "theme-light.css" if light else "theme-dark.css"), encoding="utf8").read()
tpl = open(os.path.join(here, "replay-driver.js"), encoding="utf8").read()
html = f"""<!DOCTYPE html><html><head><meta charset="UTF-8">
<link rel="stylesheet" href="../media/codicons/codicon.css"><link rel="stylesheet" href="../media/chat.css">
<style>{theme}</style></head>
<body class="{kind}">{body}
<script>window.sent=[];window.acquireVsCodeApi=()=>({{postMessage:(m)=>window.sent.push(m)}});</script>
<script src="../media/chat.js"></script>
<script>{tpl}</script></body></html>"""
open(os.path.join(here, "replay.html"), "w", encoding="utf8").write(html)
print("wrote replay.html", kind, "light" if light else "dark")
