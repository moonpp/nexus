# NEXUS

NEXUS is an independent Claude Code mod and local dashboard. It shows how a session runs: tool activity, relationships between events, and which model answered. It is not an Anthropic product.

## Try it locally

Use a Claude Code build with mod support and Node.js 22 or newer. From the project root:

```sh
npm ci
npm run cockpit:build
claude --plugin-dir ./plugins/nexus
```

Run `/nexus status` in Claude Code to confirm it loaded. Run `/nexus dashboard` to open the terminal pane. For the browser dashboard, enable `/nexus journal on` and restart Claude Code from the same scratch directory: journaling begins with the next session. Finish one test turn, then run `/nexus journal where` to find the journal directory. From the NEXUS checkout, run `npm run cockpit -- "<journal-directory>"` and enter the printed token on the local page. Use a scratch project first. Treat the dashboard token like a password.

## Privacy

Journaling is off by default. When enabled, it keeps content off by default. The browser dashboard runs on the local loopback interface, reads the journal without writing to it, and does not use a CDN. Do not share real session journals, checkpoints, or exported session data. Claude Code mods run with your local permissions, so review the source before loading any mod.

## Verify

Run `npm test`, `npm run test:cockpit`, and `npm run cockpit:check` after building the dashboard. Run `npm run validate` for strict plugin validation. For development typechecking, load the plugin in Claude Code first and generate its local API declarations (use /plugin-types if needed), then run npm run typecheck. Those declarations are not distributed with NEXUS.

## License

NEXUS’s original code is available under the [MIT License](LICENSE). Third-party dependencies retain their own licenses.
