<p align="right"><strong>English</strong> · <a href="../browser-programs.md">简体中文</a></p>

# Run Browser Programs locally

`npm run build` emits `lib/browser-use/programs.js` and its sibling `browser-program-worker.js` for Node. External MCP clients and the native sidebar share this executor through [`execute`](mcp.md#default-tools). Mori manages tasks, approvals, receipts and chat history on the host.

Follow [the clean installation instructions](../../CONTRIBUTING.md), then run these checks. The last one installs the packed host in a temporary directory and needs the public npm registry.

```sh
npm run test:browser-programs
npm run check
npm run test:browser-programs-install
```

Run this example as an ES module from the repository root.

```js
import { createBrowserPrograms } from './lib/browser-use/programs.js';

const programs = createBrowserPrograms();
const report = await programs.run({ sessionId: 'fixture', input: { code: 'return 6 * 7' } });
console.log(report.programmatic.data.value); // 42
programs.clear();
```

## Host contract

The trusted host owns the session key, optional turn ID, abort signal and `runOp(op, signal)`. Only `input` comes from the caller. It accepts `code` and optional `timeout` in milliseconds. The host refuses file paths and extra fields. Each run gets a fresh Worker and QuickJS runtime. The default provider refuses all browser calls.

A connected provider must validate every operation, task page, frame, permission and cancellation. Return `{ result: { ok: true, value, step } }` or `{ result: { ok: false, error, step } }`. Keep evidence of uncertain writes and verify their effects before acting again. The program tests use a contract fixture for the provider. The [Browser Core checks](browser-core.md#checks) exercise task pages.

Only one program per session runs at a time. Program state lives in memory for up to ten idle minutes, capped at 256 KiB per session. Call `clearSession(sessionId)` when a session ends and `clear()` at shutdown. Both also cancel matching runs. Program state has no effect on Mori chat history.

## Source and update procedure

The [manifest](../../vendor/minimax-code/programs.json) pins versions, the [upstream revision](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967) and SHA-256 for every file. Upstream paths are relative to `vendor/minimax-code/`. The build verifies these bytes. MiniMax Code first-party files retain MIT. See [third-party notices](../../THIRD_PARTY_NOTICES.md) for exceptions and dependencies.

| Source | Selection |
| --- | --- |
| `packages/local-runtime-v2/src/service/browser-use/program/` | Ten files. Only `Locator.selectOption` in `guest-library.ts` changes to preserve explicit label matching. The manifest records upstream hashes under `sha256` and edited files under `localSha256`. |
| `packages/local-runtime-v2/src/infra/async/settle.ts` | The original `settleInBackground` helper. |
| `packages/agent-tools/src/desktop/local-browser-program.ts` | Stored intact. The build takes limits on lines 19–21 and `readBrowserProgramInput` on lines 174–203 to avoid the desktop tool definitions. |
| `src/browser-use/` and `scripts/build-browser-programs.mjs` | Mori owns host lifetime, input checks, isolated Worker creation, redacted diagnostics and build-time workspace resolution. |

For an update, check the new license, publication inventory and dependencies. Copy files at matching paths, compare their Git blobs and update the hashes. Review selected lines, exports and adapters separately. Compare QuickJS versions and integrity with upstream `pnpm-lock.yaml`. Refresh both MIT notices from the installed `@jitl/quickjs-wasmfile-release-sync/LICENSE`. Run all three checks again. To roll back, revert the source, build, dependencies and notices together and rebuild in a clean checkout.
