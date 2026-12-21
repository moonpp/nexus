# Changelog

## 0.1.0

First release of NEXUS for Claude Code. Includes the terminal pane, prompt
correction with confirmation, model routing visibility, and a local browser
dashboard showing relationships and activity as a session progresses.

Journaling is opt-in and metadata-only by default. The browser dashboard reads
the local journal and works without shipping the user’s session data.

Verified on Windows: 770 automated tests, strict plugin validation, and a live
terminal-to-dashboard smoke test on Claude Code 2.1.311. The terminal pane rendered,
a correction confirmation was accepted, and the browser showed one completed
metadata-only turn. Other platforms were not manually verified.
