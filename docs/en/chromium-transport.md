<p align="right"><strong>English</strong> · <a href="../chromium-transport.md">简体中文</a></p>

# Chromium transport for Browser Core

Trusted host modules call `broker.openBrowserTransport(scope, signal)` for an existing Mori task page. The connection uses the existing extension identity, versions and host token. Extension permissions are unchanged. MCP, HTTP actions and page scripts cannot open this channel.

## Binding and stopping

The scope requires `browserId`, `sessionId`, `taskId`, `pageId`, `tabId` and `revision`. The host verifies session ownership, extension version and WebSocket origin. The extension accepts `core` messages after a matching `ready` and checks task, tab, revision and pause state before dispatch. Callers remain responsible for user approval, redaction, serializing actions and recording outcomes. Never pass model input through as debugger commands.

Each binding has a random channel identifier. Requests and replies share an ID. Cancellation, deadline and disconnect discard late replies. A write could have landed. Check the page and receipts before acting again. Takeover, closure and disconnect invalidate the binding. Reset rechecks ownership and enables page events again. Closing releases the transport and preserves the user's tab. Observe and rebind on a revision change.

## Compatibility

- The [Chrome debugger API](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted_domains) supports flat sessions from Chrome 125. Cross-process frames use the owning tab, attached session and parent relationship. Detached or unknown sessions are refused. Browser Core handles execution contexts on same-process frames.
- The command set includes page, input, accessibility and DOM operations. JavaScript dialogs use Page events. Browser-domain commands, download control and file uploads are refused. Request bodies, authentication headers and console logs are excluded from event forwarding.
- This provider requires Chromium. Firefox and Camoufox report `UNSUPPORTED_TRANSPORT`. The trusted host connects the [default tools](mcp.md#default-tools) to this channel. An unavailable transport never triggers an automatic switch to compatibility mode.

## Verification and provenance

Follow [the installation instructions](../../CONTRIBUTING.md) and run these checks. The browser test defaults to Edge. Set `EMAO_BROWSER_CHROME` to a browser that supports `--load-extension`, such as Chrome for Testing. Set `EMAO_BROWSER_HEADED=1` for a visible window. The temporary copy drops the production key and Native Messaging permission and connects only to the test broker. The test removes its temporary profile on exit.

```sh
npm run check
npm run test:chromium-transport
npm run test:chromium-transport-browser
```

The [source excerpt](../../vendor/minimax-code/excerpts/CoreTransport.ts) contains only the private `CoreTransport` class from [MiniMax Code 83d6ef8](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/tui/src/runtime/browser/headless-chrome-provider.ts#L1605-L1692). The build adds an export and includes the full MIT license and notices in the Node module. Mori supplies the provider in `lib/browser-use/chromium-transport.mjs` and `adapters/chromium/extension/browser-transport.js`.

On update verify the [manifest](../../vendor/minimax-code/transport.json), including revision, blob, lines, hashes and licenses. Run the checks again. To roll back, revert this host and extension change together and rebuild. Sessions need no migration.
