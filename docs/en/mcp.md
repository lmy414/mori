<p align="right"><strong>English</strong> · <a href="../mcp.md">简体中文</a></p>

# Mori MCP Connector

Use Claude Code, Codex, Cursor, OpenCode or VS Code with tabs in your signed-in browser. The client starts Mori’s Model Context Protocol (MCP) server over stdio. Keep the browser and extension running. You can close the sidebar.

For sidebar chat, [choose an ACP agent](usage.md#shared-agent-conversations). To continue a conversation in another client, use the [ACP proxy](agent-sessions.md). MCP alone provides browser tools.

The local program interface (`observe` / `run` / `result`) is described in [Local program interface](local-actions.md).

## Copy the local configuration

1. [Install the host and extension](installation.md). Check the connection in **Settings → Connection**.
2. Open **Settings → Tools & MCP → MCP connector**. Choose the client format and click **Copy config**.
3. Merge the `emao-browser` entry into your existing settings. Keep other servers. Update an existing entry with that name instead of adding it twice.
4. Reconnect the MCP server in the client and look for `emao_browser` in its tool list. Try a request with the sidebar closed.

| Client | Typical configuration file | Section |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `mcpServers` |
| Cursor | `.cursor/mcp.json` | `mcpServers` |
| Codex | `.codex/config.toml` in a trusted project or your home directory | `[mcp_servers.emao-browser]` |
| OpenCode | `opencode.json` | `mcp` |
| VS Code | `.vscode/mcp.json` | `servers` |

The connector uses absolute paths to Node.js and `bin/mcp-server.mjs` and passes the local state directory via `--state-dir`. These paths are machine-specific. After moving the installation, click **Detect again** and copy the updated configuration.

## Manual configuration

The examples assume a checkout at `C:/Tools/mori`, `node` on the client’s `PATH`, and the default state directory on both sides. Replace the path and choose one format. Forward slashes work on Windows.

### Claude Code and Cursor

```json
{
  "mcpServers": {
    "emao-browser": { "command": "node", "args": ["C:/Tools/mori/bin/mcp-server.mjs"] }
  }
}
```

### Codex

```toml
[mcp_servers.emao-browser]
command = "node"
args = ["C:/Tools/mori/bin/mcp-server.mjs"]
```

### OpenCode

```json
{
  "mcp": {
    "emao-browser": { "type": "local", "command": ["node", "C:/Tools/mori/bin/mcp-server.mjs"] }
  }
}
```

### VS Code

```json
{
  "servers": {
    "emao-browser": { "type": "stdio", "command": "node", "args": ["C:/Tools/mori/bin/mcp-server.mjs"] }
  }
}
```

## Try a read-only request

Send this prompt in the external client.

> Use Mori to list connected browsers and containers. Ask me which one to use if there are several. List its tabs and read the title and first heading on the page I choose. Do not click or submit forms.

If the client supports direct tool calls, pass each object to `emao_browser` in sequence. Use the selected `browsers` entry’s `id` for `browserId` and the selected `pages` entry’s `id` for `pageId`.

```json
{"action":"browsers"}
```

```json
{"action":"list_pages","browserId":"<browserId>"}
```

```json
{"action":"snapshot","browserId":"<browserId>","pageId":"<pageId>"}
```

Use `bind` to select a default `browserId` for the current session and `unbind` to clear it. Each Firefox or Camoufox container has a separate ID. Before clicking or typing, obtain a fresh `ref` and `revision` from the snapshot. See the [action reference](usage.md#action-reference).

### Switch the task page

`open` and `new_page` set the task target to the returned `pageId`. Changing the foreground tab leaves that target in place. To switch, call `list_pages` and then `snapshot` with the desired `pageId`. Later calls in the same task can omit `pageId`. If the target disappears, select a new one explicitly and check the previous action before retrying.

## Same-page action sequences

When Chromium advertises `features.sequences: 1`, use `sequence` to run up to 20 known actions on the same observed `pageId` and `revision`. Each operation identifies a target by `ref`, `selector`, exact `role` and `name`, or a unique actionable control's exact `name`.

```json
{"action":"sequence","pageId":"page-id","revision":3,"operations":[{"action":"fill","ref":"title-ref","text":"Title"},{"action":"fill","ref":"body-ref","text":"Body"},{"action":"click","ref":"menu-ref"},{"action":"click","name":"Chosen option"},{"action":"verify","ref":"title-ref","text":"Title"}]}
```

Operations include `fill`, `click`, `select`, `check`, `press`, `wait`, `verify`, and an optional final `snapshot`. Named clicks wait for a unique ready target and pin its reference. `press` requires an explicit target, while `verify` checks the exact value of a field. The result includes the completed prefix and a current observation. A failed action, stale reference, unexpected navigation or dialog, or confirmation stops the remaining steps. Inspect possible dispatched effects before continuing. Older adapters can use `batch`.

The automatically shared sidebar page includes verified page identifiers and actionable control references without automatically including input field values. Use fresh observations when the page changes.

## Edge binds but page calls time out

`browsers` and `bind` use the local registration. Check liveness with `list_pages`. To take over a blocked task, call `task_pause` with `paused: true` for that task. The updated Chromium extension handles tab inventory and task pause independently of page scripts.

For `ADAPTER_UNRESPONSIVE`, check the window, frozen tabs and native dialogs. If tab inventory still fails, reconnect from the extension. After recovery, select the target explicitly with `pageId` and inspect `snapshot` or `result`. A write might already have happened. Avoid automatic retries.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The connector cannot find the host | Run `.\scripts\install-native.ps1` in the current checkout, reload the extension and click **Detect again**. Older hosts may lack `mcpConfig`. |
| The server fails to start | Check Node.js, the script path and dependencies. Run `node bin/emao-browser.mjs browsers` in the repository root. |
| The tool exists but `browsers` is empty | Check the browser and extension connection. Verify that both sides use the same state directory. `--state-dir` overrides `EMAO_BROWSER_STATE_DIR`. |
| Browser access works but chat history is missing | Connect through the ACP proxy with the same agent, working directory and Mori session ID to share a conversation. |
| You want to stop browser actions | Right-click the extension icon and choose **Pause page actions in this browser**. Removing shared pages only changes what accompanies future prompts. |
