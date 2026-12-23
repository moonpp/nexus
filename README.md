# NEXUS

NEXUS is an independent Claude Code mod and local dashboard. It shows how a session runs: tool activity, relationships between events, and which model answered. It is not an Anthropic product.

## 20-second demo

![NEXUS browser dashboard demo: a synthetic prompt, the session graph, and the model that answered.](docs/nexus-demo.gif)

The dashboard is real; the session data are synthetic. [Try it locally](#try-it-locally).

## Try it locally

**Requirements:** Node.js 22 or newer and a Claude Code build with mod support. NEXUS v0.1.0 was smoke-tested on Windows with Claude Code 2.1.311.

### 1. Open the terminal dashboard

From the NEXUS checkout, install the dependencies and build the browser dashboard:

```sh
npm ci
npm run cockpit:build
```

Open a separate scratch project and load NEXUS from your checkout. Replace the example path with the actual absolute path to `plugins/nexus`:

```sh
claude --plugin-dir "/path/to/nexus/plugins/nexus"
```

In Claude Code, run `/nexus status` to confirm NEXUS loaded, then `/nexus dashboard` to open the terminal pane. You do not need to enable journaling for this step.

### 2. Open the browser dashboard

1. In that scratch session, run `/nexus journal on`. Exit and start a **new** Claude Code session in the **same scratch directory** with NEXUS loaded. Journaling begins in the new session, not the current one.
2. Complete a test turn using a synthetic prompt, such as `Reply with the word ready.` Run `/nexus journal where` and copy the full directory it prints.
3. In a second terminal, return to the NEXUS checkout and run the command below. Replace the entire example path with the path printed in step 2. Use `npm.cmd` instead of `npm` in Windows PowerShell if it blocks `npm.ps1`.

   ```sh
   npm run cockpit -- "/actual/path/to/.nexus/journal"
   ```

4. Open the local URL printed by the command and enter the token printed beside it. Look for the completed test turn. Treat the token like a password.

**`cockpit: no journal directory`?** Make sure you used the path printed by `/nexus journal where`, not the example path. Confirm you restarted in the same scratch directory and finished at least one turn after restarting.

## Privacy

Journaling is off by default. When enabled, it keeps content off by default. The browser dashboard runs on the local loopback interface, reads the journal without writing to it, and does not use a CDN. Do not share real session journals, checkpoints, or exported session data. Claude Code mods run with your local permissions, so review the source before loading any mod.

## Verify

Run `npm test`, `npm run test:cockpit`, and `npm run cockpit:check` after building the dashboard. Run `npm run validate` for strict plugin validation. For development typechecking, load the plugin in Claude Code first and generate its local API declarations (use /plugin-types if needed), then run npm run typecheck. Those declarations are not distributed with NEXUS.

## License

NEXUS’s original code is available under the [MIT License](LICENSE). Third-party dependencies retain their own licenses.
