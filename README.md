# ⚒ Anvil — your own AI code editor

Anvil is a small, original AI code editor: **Monaco** (the editor component inside VS Code),
a **Claude coding agent**, and an **MCP client** that loads your MCP servers — with
**REA (Reverse Engineer Anything)** preconfigured, so the agent can inspect built apps,
binaries and websites while it codes.

![Anvil editor: file explorer, Monaco editor and the agent panel, with REA connected over MCP](docs/screenshot.png)

## Features

- File explorer, tabs, syntax highlighting, Ctrl+S to save
- Agent chat (Claude Opus 5.6, adaptive thinking shown as "Thinking")
- Agent tools: `list_dir`, `read_file`, `search_text`, `write_file`, `run_command`
- **Every edit is shown as a side-by-side diff** — you Accept or Reject it
- **Every shell command needs your approval** before it runs
- All file access is confined to the open folder
- MCP servers from `%APPDATA%\Anvil\mcp.json` (seeded from Cursor's `~/.cursor/mcp.json`,
  which includes REA). Its 288 tools are found on demand through Claude's tool search,
  so they don't fill the context window.

## Run

```powershell
git clone https://github.com/<you>/anvil-editor.git
cd anvil-editor
npm install
node node_modules/electron/install.js   # only if npm skipped Electron's download
npm start
```

Or double-click `Start Anvil.cmd`. To open a specific folder: `npm start -- C:\path\to\folder`.

## Claude credentials

Anvil needs an Anthropic API key (Claude Console, separate from claude.ai):

1. Create a key at https://platform.claude.com → API keys.
2. In Anvil click **Settings**, paste the key, click **Save**.
   It is stored encrypted with Windows DPAPI in `%APPDATA%\Anvil\settings.json`.

Alternatively set `ANTHROPIC_API_KEY`, or sign in with the `ant` CLI
(`ant auth login`; https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart).
API usage is billed to your Console account. Opus 5.6 requires 30-day data retention
on your organization.

If Claude's safety classifiers decline a request, Anvil asks the API to retry it on a
fallback model (`fallbacks: "default"`); remove that line in `src/agent.js` to turn it off.

## Project layout

| File | What it does |
|---|---|
| `src/main.js` | Electron main process: window, workspace file access, settings, IPC |
| `src/agent.js` | The agent: streaming tool loop on the Claude Messages API, local tools, approvals |
| `src/mcp.js` | MCP client manager (stdio servers such as REA) |
| `src/preload.js` | Safe bridge between the UI and the main process |
| `src/renderer/` | UI: file tree, Monaco tabs, chat, diff review, settings |
| `scripts/test-mcp.js` | `npm run test:mcp` — connects to REA and calls one tool |

## Ideas to build next

- Inline AI edits (select code → Ctrl+K → instruction)
- Tab autocomplete with a fast model (Claude Haiku 5.5)
- Integrated terminal (xterm.js + node-pty)
- Git panel, multiple chats, saved conversations
- Package as an installer with electron-builder

## Notes

- `npm audit` reports a dompurify advisory through `monaco-editor`; Anvil only renders
  your own files locally. Re-check when Monaco ships an update.
- Use REA only on software you own, open-source projects, or CTF/practice targets.
