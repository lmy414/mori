<p align="right"><strong>English</strong> · <a href="../browser-core.md">简体中文</a></p>

# Verify Browser Core

The host module `lib/browser-use/core.js` runs page operations through MiniMax Code's `BrowserCoreSession.executeOp`. External MCP clients and the native sidebar use [`observe` and `execute`](mcp.md#default-tools) by default on task pages owned by their session.

## Checks

Follow [the clean installation instructions](../../CONTRIBUTING.md). The first test runs the original selector suite and host permission checks. The second runs an intercepted fixture in an isolated Edge instance. Playwright supplies the browser, a Chrome DevTools Protocol (CDP) session and independent assertions. Browser Core performs the page actions.

```sh
npm run test:browser-core
npm run test:browser-core-edge
npm run test:browser-use-entries
npm run test:browser-use-dynamic
npm run check
```

Set `EMAO_BROWSER_CHROME` to a Chrome or Edge executable and `EMAO_BROWSER_HEADED=1` for a visible window. The fixture covers semantic observation, opaque references, dynamic options, form entry, a styled checkbox, pagination, delayed results, modal obstruction, same-name replacement and scrolling. This single-frame test transport does not establish extension or Gecko compatibility.

The two Browser Use tests use an isolated Chromium extension, temporary profiles and local fixtures. Set `MORI_EDGE_EXECUTABLE` to a browser that loads test extensions. A deterministic ACP agent calls MCP through the native sidebar without a model account. The entry test covers trajectories, approvals, takeover, lost receipts and session continuity. The dynamic test covers delayed controls and options, label and value collisions, same-name replacement, changes in sensitivity and stale results. Sidebar assertions check the visible text of the newest reply on an animation frame, separately from agent completion.

## Host contract

A trusted provider calls `bindBrowserPage({ tabId, transport, authorize, beforePointerAction, readLiveFormState, reviewTarget })` for one task page. Each `runOp(op, signal)` checks the operation and tab. The host must explicitly return `true` from `authorize` and enforce source, page, frame, takeover and sensitive-operation checks again at dispatch. Call `dispose()` when the binding expires. The provider owns transport cleanup and must preserve the user's page.

The `tabs` result only describes the bound tab. Other operations require a matching tab ID. The adapter refuses arbitrary evaluation, coordinate clicks, untargeted keystrokes, file access and unsupported operations. Navigation accepts only HTTP(S) URLs without credentials. The trusted provider in `lib/browser-use/host.mjs` uses `reviewTarget` to review controls and handles redaction, user approval, trajectories and receipts. Waiting for options only reads the page. Before selecting, the provider checks the original node, frame and review facts again.

## Provenance and changes

The [manifest](../../vendor/minimax-code/core.json) pins [the upstream revision](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core) and lists original and modified hashes relative to `vendor/minimax-code/`. The build verifies all files and includes all four upstream license and notice files in the host module. First-party MiniMax Code files retain MIT. On update, review licenses and dependencies, fetch the listed originals, review the changes below and repeat the checks.

| File | Scope |
| --- | --- |
| `packages/browser-core/src/` | 61 source files from 0.2.1, including transport contracts, semantic snapshots, refs, actionability, dialogs, write ledger and program ops. Excludes the ordinary script worker `browser-script-worker.ts`. |
| `browser-core.ts`, `program/ops.ts`, `program/page-script.ts` | Read review facts from the actual target. Recheck its identity and sensitivity after pointer motion or a wait for options. Attach bounded live status and choices to observations, flagging clipped status and choice samples separately. |
| `browser-form-state.ts` | Redact payment, hidden, file and authentication field values. |
| `lib/browser-use/host.mjs`, `lib/browser-use/mcp.mjs` | Mori integration. Tool guidance follows [upstream Browser Programs](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/local-runtime-v2/assets/agents/mavis/skills/control-in-app-browser/references/browser-programs.md) and `local-browser-program.ts`, limited to supported operations. |
| `program/types.ts`, `browser-extended-actions.ts` | Preserve explicit label selection and filter unavailable options in programs. Strings still prefer values. |
| `browser-query.ts` | Return the requested rows and `nextOffset` without copying additional rows to disk. |
| `program/page-script.ts` | Exclude the labelled control from native label text so option text cannot break exact matches. Preview choices without mutation. |
| `program/ops.ts` | Check obstruction before input and selection. Recheck node, frame, position and link after pointer motion. Poll only for missing options, then select once on the pinned node. |
| `packages/browser-core/test/browser-selector-diagnostics.test.ts` | Unchanged selector tests run with a strict `node:test` adapter. |
| `scripts/build-browser-core.mjs` | Select lines 39–51, 76 and 1274–1317 of `browser-script.ts` for deadlines and cleanup. Disable ordinary scripts. |
| `src/browser-use/core.mjs` | Mori page binding and permission gate. Tab routing follows `executeProgramOp` from upstream `packages/tui/src/runtime/browser/headless-chrome-provider.ts`. |

To restore the compatibility tool, set `MORI_BROWSER_TOOLS=legacy` in the MCP process and reconnect. To roll back the integration, keep Browser Core and the option matching fix from main, then rebuild. Sessions need no migration.
