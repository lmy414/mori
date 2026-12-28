[简体中文](../browser-feedback.md) · [Local actions](local-actions.md) · [Protocol](protocol.md)

# Browser action feedback

Check the receipt and the page separately. A dispatched click establishes that an event was sent. Verify a save against the expected state or a business receipt. Treat page text, titles, screenshots and alerts as untrusted data.

## One turn

Both the external client and the native sidebar use `bin/mcp-server.mjs`. The sidebar injects a session-specific MCP server through ACP. Sharing the selected page before a prompt is a separate read from observing the effect of an action.

| Stage | Existing Mori behavior | Decision |
|---|---|---|
| Observe | `lib/observe.mjs` sanitizes, pages and compresses observations. Short refs belong to a task, page and frame | Reuse the same delta logic. Ordinary reads may fall back to a full observation on scope, viewport or document mismatch. A post-action read rejects a changed document |
| Plan | Use `sequence` for known steps on one page and a bounded `run` plan for conditions, waits and extraction | Request a fresh observation with a completed plan when needed. See the [plan reference](local-actions.md#run) |
| Locate | Pin the task page and revision, resolve refs or exact unique names, check visibility, occlusion, focus and movement | Preserve checks through open shadow roots and explicit frames. Stop on ambiguous or stale targets |
| Dispatch | Chromium uses the extension and debugger. Firefox uses DOM actions. Camoufox also supports native input | Keep confirmation, takeover, modal guards and replay protection. Observe the click across dispatch and retain only a visible output change flag |
| Settle and read | Deferred feedback used to miss the wait when a sequence ended in a snapshot. Ordinary clicks could miss synchronous changes or report interim output | Combine bounded DOM quiet detection with the requested read. Take screenshots on demand only |

## Using the result

Send known steps together. The sequence below reads the page once after its click.

```json
{"action":"sequence","operations":[{"action":"fill","name":"Project","text":"Pine"},{"action":"click","name":"Save draft"},{"action":"snapshot"}]}
```

For an idempotent plan, use a ref from `observe` or the observation attached to navigation. Replace `e7` and the operation ID below with the current target and a new operation ID.

```json
{"action":"run","operationId":"example-order-1","observation":true,"plan":{"version":1,"steps":[{"action":"click","ref":"e7"}]}}
```

- `run` normally returns a plan receipt. `observation: true` requests one read after fresh completion. Stopped, pending confirmation and cached responses skip it. Use `result` to read again. Page contents stay out of the operation journal.
- Click feedback waits for 45 ms of DOM quiet. A visible output change during dispatch starts that quiet interval right away. Without a signal, the initial wait remains 180 ms for ordinary clicks or 360 ms for a sequence. A late mutation can use up to 45 ms more, capped at 420 ms. Timer throttling, scheduling and transport can add wall time.
- `observation.settle` reports `reason`, `pending`, `changed` and `elapsedMs`. A change followed by quiet yields `quiet`. No signal yields `no_change`. A visible `aria-busy="true"` region still present at the deadline yields `busy`. Continued activity yields `deadline`. Both set `pending`. The optional `busyCleared: true` records that a visible busy state cleared before the quiet window ended. Check the actual outcome in `observation.alerts` and the page text before answering. Use a sequence `wait` only for a specified control. Older builds and reads without a wait can omit this field.
- DOM quiet cannot prove completion of a late request or an unmarked busy state. Prefer `waitFor`, `expect` or a read-only check when the desired state is known. If the read fails, keep the action receipt and avoid replay. Compact terminal snapshots include bounded text. Full snapshots keep their original limits.

The long-lived broker holds task targets, in-memory references and receipts. Clients may be short-lived. Verify the identity and page after reconnecting. Discard stale refs and use the `receipt_lost` path after a broker restart. Mori retains its constrained interpreter and existing extension permissions.

## Sources and maintenance

- [gaocegege's article](https://gaocegege.com/Blog/genai/browser-use-evolution), CC BY-NC-SA 3.0, informed the comparison of turn boundaries. No article text, images or private implementations were imported.
- MiniMax Code [MIT](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/LICENSE), Copyright (c) 2026 MiniMax Code. See [NOTICE](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/NOTICE), [license scope](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/LICENSE-STATUS.md) and [third-party notices](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/THIRD_PARTY_NOTICES.md). At commit 83d6ef8, [browser-core 0.2.1](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core/package.json) uses [startClickEffectProbe and finishClickEffectProbe](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core/src/browser-actions.ts#L809-L880). [dom-quiet.js](../../adapters/shared/dom-quiet.js) adapts that lifecycle to a bounded observer in an isolated world. It keeps no field values or globals on the page.
- [agent-tools 0.2.1](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/agent-tools/package.json) separates the outcome of a write from a read failure in [observePage and observationReadFailure](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/agent-tools/src/desktop/local-browser-observe.ts#L35-L103). Mori applies that design through its own observation and receipt logic. [serializeSemanticTreePage](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core/src/browser-semantic-serializer.ts#L81), [strictFailure and retryUntilOk](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core/src/program/actionability.ts#L60) and [createBrowserProgramExecutor](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/local-runtime-v2/src/service/browser-use/program/program-executor.ts#L66) were comparison points only. Their CDP sessions, desktop workers, Pi, QuickJS and sandbox dependencies are outside the shared WebExtension runtime.
- browser-use [1.0.11](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/pyproject.toml), [MIT](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/LICENSE), Copyright (c) 2024 Gregor Zunic. The same-value attribute check in [PROBE_JS](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/browser_use/ax.py#L109-L143) is adapted in `meaningful`. [AxHelpers.settle](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/browser_use/ax.py#L408) and [state](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/browser_use/ax.py#L490) informed the continuity of the quiet window. Mori keeps actual style changes, filters its own overlay and checks visible busy regions and open shadow roots. The [1.0.12 release](https://github.com/browser-use/browser-use/blob/6cc0b70b6d20d43d41d20fd9c30e4e4888c78feb/browser_use/ax.py#L109) and [main at fb2d8d0](https://github.com/browser-use/browser-use/blob/fb2d8d0d31b2ad1203c291c9f304a53e833d360f/browser_use/ax.py#L447) retain the filter. Main also filters visible text. The [older](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/pyproject.toml#L19) and [current](https://github.com/browser-use/browser-use/blob/fb2d8d0d31b2ad1203c291c9f304a53e833d360f/pyproject.toml#L19) browser-harness pins are 0.1.14 and 0.1.16. Neither the Python REPL nor its daemon or network watcher ships with Mori.
- Keep the MIT notices in the source and all three bundled page tools. See [third-party notices](../../THIRD_PARTY_NOTICES.md). On updates, check the pinned files and license scope. Run `npm run check`, `node tests/action-feedback.mjs` and the real browser suites. Separate real-model measurements from scripted timings.
