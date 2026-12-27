<p align="right"><strong>English</strong> · <a href="../browser-core.md">简体中文</a></p>

# Verify Browser Core

The host module `lib/browser-use/core.js` runs page operations through MiniMax Code's `BrowserCoreSession.executeOp`. This slice verifies a controlled page. Sidebar, chat history and model tools keep their current entry points.

## Checks

Follow [the clean installation instructions](../../CONTRIBUTING.md). The first test runs the original selector suite and host permission checks. The second runs an intercepted fixture in an isolated Edge instance. Playwright supplies the browser, a Chrome DevTools Protocol (CDP) session and independent assertions. Browser Core performs the page actions.

```sh
npm run test:browser-core
npm run test:browser-core-edge
npm run check
```

Set `EMAO_BROWSER_CHROME` to a Chrome or Edge executable and `EMAO_BROWSER_HEADED=1` for a visible window. The fixture covers semantic observation, opaque references, dynamic options, form entry, a styled checkbox, pagination, delayed results, modal obstruction, same-name replacement and scrolling. This single-frame test transport does not establish extension or Gecko compatibility.

## Host contract

A trusted provider calls `bindBrowserPage({ tabId, transport, authorize, beforePointerAction, readLiveFormState })` for one task page. Each `runOp(op, signal)` checks the operation and tab. The host must explicitly return `true` from `authorize` and enforce source, page, frame, takeover and sensitive-operation checks again at dispatch. Call `dispose()` when the binding expires. The provider owns transport cleanup and must preserve the user's page.

The `tabs` result only describes the bound tab. Other operations require a matching tab ID. The adapter refuses arbitrary evaluation, coordinate clicks, untargeted keystrokes, file access and unsupported operations. Navigation accepts only HTTP(S) URLs without credentials. Model access still requires upper-layer approval, redaction, events and receipts.

## Provenance and changes

The [manifest](../../vendor/minimax-code/core.json) pins [the upstream revision](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core) and lists original and modified hashes relative to `vendor/minimax-code/`. The build verifies all files and includes all four upstream license and notice files in the host module. First-party MiniMax Code files retain MIT. On update, review licenses and dependencies, fetch the listed originals, review the changes below and repeat the checks.

| File | Scope |
| --- | --- |
| `packages/browser-core/src/` | 61 source files from 0.2.1, including transport contracts, semantic snapshots, refs, actionability, dialogs, write ledger and program ops. Excludes the ordinary script worker `browser-script-worker.ts`. |
| `program/types.ts`, `browser-extended-actions.ts` | Preserve explicit label selection and filter unavailable options in programs. Strings still prefer values. |
| `browser-query.ts` | Return the requested rows and `nextOffset` without copying additional rows to disk. |
| `program/page-script.ts` | Exclude the labelled control from native label text so option text cannot break exact matches. Preview choices without mutation. |
| `program/ops.ts` | Check obstruction before input and selection. Recheck node, frame, position and link after pointer motion. Poll only for missing options, then select once on the pinned node. |
| `packages/browser-core/test/browser-selector-diagnostics.test.ts` | Unchanged selector tests run with a strict `node:test` adapter. |
| `scripts/build-browser-core.mjs` | Select lines 39–51, 76 and 1274–1317 of `browser-script.ts` for deadlines and cleanup. Disable ordinary scripts. |
| `src/browser-use/core.mjs` | Mori page binding and permission gate. Tab routing follows `executeProgramOp` from upstream `packages/tui/src/runtime/browser/headless-chrome-provider.ts`. |

To roll back, revert this module, its build and tests and rebuild. No user data migration is required.
