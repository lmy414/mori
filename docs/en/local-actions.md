<p align="right"><strong>English</strong> · <a href="../local-actions.md">简体中文</a></p>

# Local program interface: observe / run / result

Mori has two entry points for browser automation: an external MCP client and the ACP agent inside the sidebar. The sidebar injects the same `bin/mcp-server.mjs` into its agent session, so both entries reach **one local host**: task identity, plan validation, bounded interpretation, observation history, receipts and cancellation all run locally, and the extension only executes atomic actions it already implements.

This is a local candidate, not a store release. It coexists with `snapshot`, `sequence` and `batch`; existing callers do not need to change.

## Three semantics

| Action | Purpose | Writes |
| --- | --- | --- |
| `observe` | Semantic observation with short refs; optional viewport, container scope, paging and delta against a baseline | No |
| `run` | Submits one `version:1` data plan; known steps run locally and stop at user decisions, permissions or unknown side effects | Yes (per plan) |
| `result` | Read-only status of the latest run of this task: completed prefix, stop reason and current delta | No |

`run` requires an `operationId`. The same id with the same plan returns the original receipt or an in-progress status; the same id with a different plan is rejected (`OPERATION_CONFLICT`). After a host restart the original receipt is gone and the same id is never replayed (`receipt_lost`): observe again and use a new id.

## observe

Arguments: `pageId`, `frameId`/`frameRef`/`frame`, `viewport`, `within` (`ref` / `selector` / `role`+`name`), `offset`, `limit`, `maxText`, `baseline` (`last` / `none` / `observationId`).

Returns the observation version (`observationId`, `sequence`, `revision`, `documentId`), short refs (`e1`, `e2`, … valid inside the current task only), `role`/`name`/necessary states, truncation flags and a `negotiated` capability table.

- No full DOM, hidden inputs or sensitive field values: password, token and card fields report `sensitive: true` without a value.
- First frame, navigation, missing baseline, viewport or scope changes, and a delta that is not smaller than the full result all fall back to a full observation with `diff.reason`.
- An unchanged page returns an empty delta with `diff.unchanged: true`.
- Navigation revision and observation sequence are separate. A change of element identity retires the old short ref.

Use a short ref from the latest observation directly in `click`, `fill` or a same-page `sequence`. This saves a second `snapshot`. The browser, session, task, page and frame must all match. For a child frame, pass the observed `frameId`. For a single action, include `observationId` to require that exact version. If pagination, filtering or navigation removed the target from the latest observation, expect `STALE_REF`. Check the current state and completed actions before continuing. Treat refs as opaque and discard them on reconnection.

Compact observations list visible controls only. Check `inViewport` for on-screen visibility. When attached compact feedback sets `visibleByDefault: true`, a missing `states.visible` means true. Explicit `snapshot` calls retain the original fields. The outline includes up to 24 landmarks and headings. A delta includes the outline only if it changed. Check `alerts` and pagination hints.

## run

Pass `observation: true` to request the page result after completion. See [action feedback](browser-feedback.md) for pending states and how to check a receipt without repeating a write.

A plan is **data**, not code. The host validates it against a whitelist and interprets it; the extension never interprets a plan, and neither plan data nor page text can become an executable instruction.

```json
{
  "version": 1,
  "steps": [
    { "action": "fill", "name": "Title", "text": "…", "expect": { "name": "Title", "state": "value", "text": "…" } },
    { "type": "if", "condition": { "name": "Category", "state": "selectedOption", "text": "" },
      "then": [{ "action": "select", "name": "Category", "text": "Tech" }] },
    { "type": "foreach", "list": ["Tag A", "Tag B"], "item": "tag",
      "steps": [{ "type": "if", "condition": { "name": "{{tag}}", "state": "checked", "checked": false },
                   "then": [{ "action": "check", "name": "{{tag}}", checked: true }] }] },
    { "action": "click", "name": "Open menu" },
    { "type": "waitFor", "condition": { "role": "menuitem", "name": "Target option", "state": "ready" }, "timeout": 2000 },
    { "type": "assert", "condition": { "selector": "#status", "state": "text", "text": "Saved once" } },
    { "type": "extract", "name": "saved", "from": { "selector": "#status", "property": "text" } }
  ]
}
```

- Nodes: `action`, `if`, `foreach`, `waitFor`, `assert`, `extract`.
- Actions: `click`, `fill`, `type`, `insert_text`, `clear`, `select`, `check`, `hover`, `press`, `scroll`. Upload, download, dialogs, scripts and clipboard stay outside plans and keep their existing gates.
- Conditions: element states `ready` / `value` / `text` / `checked` / `selectedOption` / `selected` / `bold` / `italic` / `center` / `hidden`, visible page text `{ "text": "…" }`, or a variable comparison `{ "var": "x", "equals": … }`.
- Targets prefer a fresh short ref; semantic locators (`selector`, `role`+`name`, `name` alone) are used only after the extension proves uniqueness, and ambiguity is refused.
- Every write re-checks pause/takeover state and registers intent first; clicks still go through the existing spend confirmation, which a plan cannot bypass.
- `run` shares the modal gate with the legacy `sequence`: the modal state is re-checked before every write and after every wait, a new modal stops the plan (`UNEXPECTED_DIALOG`), nothing is written behind a dialog and no dialog is ever accepted automatically.
- A condition may carry `frameId` to be read in its own scope; when the adapter has not negotiated it the whole plan is refused before execution (`UNSUPPORTED_CONDITION_SCOPE`) and never falls back to the top document.
- Limits: 64 atomic steps, 20 iterations, nesting 3, 60 s total, 16 KiB summary. Over-budget plans are rejected before any write (`PLAN_LIMIT_EXCEEDED`).

### Receipt classes

| outcome | Meaning |
| --- | --- |
| `not_sent` | Never sent (validation, pause, skip, pending confirmation) |
| `dispatched_unconfirmed` | Dispatched, business result unconfirmed |
| `verified` | Confirmed by **this action's own** postcondition, which was checked and unsatisfied before dispatch |
| `failed` | Known failure |
| `unknown` | Outcome unknown (lost receipt, disconnect, cancellation) |

A delivered click is not a saved record. Only a postcondition bound to this action and unsatisfied before dispatch may promote a result to `verified`; no later read and no already-satisfied condition can. After `unknown` only read-only nodes may run (they never change that write's conclusion), any later write stops, `safeToContinue` is `false` and nothing is replayed.

When the condition already held before dispatch, the later state proves neither success nor failure: the receipt stays `dispatched_unconfirmed` with `postconditionAlreadySatisfied`, and the plan stops with `postcondition_unattributable`.

`not_sent` and `unknown` are separated by the reported **dispatch stage**, not by guessing from an error name: the host and the adapter report whether the request could have reached the page (`host_before_dispatch` / `before_dispatch` / `after_dispatch`). Only a refusal that is known not to have been dispatched is `not_sent`; errors such as `DIALOG_OPEN` that can appear after dispatch stay `unknown`. Adapters that report no stage fall back to the refusal allowlist.

For a page-script action the dispatch boundary is where the action's own effect starts; scrolling, focusing and the pointer approach are preparation. When the page refuses before that effect starts, for example because the target moved while the pointer approached, the receipt is `not_sent`. That only means **this target write was not dispatched**; preparation or earlier steps may already have changed the page, so `stopped.beforeDispatch`, `stopped.pageMayHaveChanged` and `next` ask for a fresh `observe`, an adjusted remaining plan and a new `operationId` instead of replaying the old plan, and a plan that would trigger the same page change has to be changed first. Anything that may already have had an effect, any interrupted transport and any lost receipt still stop as `unknown`.

A receipt is bound to task, browser, page and document and carries `pageId` and `documentKey`. The same `operationId` submitted for another page or document is safely refused with `OPERATION_SCOPE_CONFLICT` instead of returning the old page's receipt.

`limits.timing` splits a `run` into `dispatchMs` (writes), `readMs` (single verification reads), `waitMs` (real waiting) and `otherMs`, so a fixed flow can be told from a dynamic one.

### Confirmation and resume

A click that needs spend confirmation suspends the plan **before dispatch** and returns `status: "confirmation_required"` with `pending`. After the user agrees, call `run` again with the **same `operationId`, the same plan and the `confirmId`**; only the pending step continues and no completed prefix is replayed.

## result

Arguments: `operationId` (defaults to the latest run of this task), `pageId`, `observation: false` (skip the delta).

Returns status, step indices, redacted receipts, stop/wait reason, the currently observable delta and `safeToContinue`. `result` never performs an action.

## Capability negotiation

| Capability | Feature flag | When unsupported |
| --- | --- | --- |
| Viewport-scoped observation | `observeViewport` | Full observation with `viewport_unavailable` |
| `checked` / `selectedOption` / `hidden` / `text` conditions | `planConditions` | `UNSUPPORTED_CONDITION`, nothing written |
| `extract` read-only reads | `planRead` | `UNSUPPORTED_EXTRACT`, nothing written |
| Plan-level modal guard | `modalGuard` | Refused before execution with `UNSUPPORTED_MODAL_GUARD` |
| Frame-scoped conditions | `frameConditions` | Refused before execution with `UNSUPPORTED_CONDITION_SCOPE` |

`run` requires `planConditions`, `planRead` and `modalGuard`; a missing one refuses the whole plan before execution instead of degrading into unguarded writes.

## Action trajectory (three options)

One setting, “Action trajectory”: **Full animation** (default), **Reduced animation**, **Turn off trajectory animation**. The legacy `overlay`, `pointerMotion` and `showPresenceBar` keys migrate once into this single value and are then removed, so no contradictory switches survive an upgrade.

- Full animation: continuous virtual pointer, short intent bubble, landing feedback, four dots while waiting.
- Reduced animation: static pointer and static emphasis, no long flights, ripples or loops.
- Off: no pointer, bubble, ripple or trail (a real click draws no static ripple either).

The retired "snappy" pointer style is part of these three options now: migrating to the default option shows one light hint in the settings and the panel, which can be dismissed. No option is added, and an old off choice or an explicit preference is never overridden.

Every option keeps the red stop key at the bottom centre of the page plus required confirmation and abnormal prompts. The stop key uses the real cancel channel (the extension pauses and aborts in-flight requests); it does not merely hide the visual layer. Without an explicit preference the system reduced-motion setting is honoured at runtime without rewriting user settings, and clicking the already selected option in the settings page persists that explicit choice.

A host-side `waitFor` shows the real four-dot waiting state and clears it as soon as the wait ends; a pause from the panel or settings page no longer queues behind the task it must stop and aborts in-flight requests immediately.

## Local trial

```powershell
npm run trial                 # serve the isolated page and print a copy-paste instruction
npm run trial -- --run        # also open a task page and run observe -> run -> result
npm run trial -- --serve-only # serve the page only
npm run trial -- --run --keep-service  # keep a local service this run started
```

The trial page listens on 127.0.0.1 only and contains an async second-level menu, duplicate named buttons, open Shadow DOM, a same-origin iframe and a delayed save receipt. It never touches a real site or account. `--run` needs a browser with this candidate extension connected to the local service.

Exit: only a `--run` that completed and whose receipt was verified exits 0. A run that stopped, was cancelled, waits for a confirmation or was never verified exits 2, an error exits 1, and Ctrl+C cancels, cleans up and exits 130. Every case closes the page server, including the browser's keep-alive connections, and any local service the run started. The browser is never killed, and a leftover handle is reported before the process ends.

The native side panel follows the connection between the browser and the local service: a panel that opens before the browser registers recovers on its own (event plus bounded retry), a disconnect shows an accurate hint, and recovery only re-reads pages, agents and sessions. No action is replayed and the panel never has to be reopened.

## Verification

```powershell
npm test                      # unit and host tests (including 27 program-interface tests)
npm run test:local-actions    # real extension, isolated profile, local page, end to end (37 checks)
npm run test:panel-status     # real side panel: opened first, late registration, disconnect, service back
npm run test:trial-exit       # the trial entry's failure and cancel exits
npm run test:isolated-trial   # the isolated trial entry: success, missing precondition, abort, manual mode, preset tier
```

## Known boundaries

- Frame-scoped conditions are supported only when the adapter negotiates `frameConditions`; cross-origin frames were not verified on a real browser.
- Locate non-interactive elements (such as status text) with `selector`; `name`-only locators match interactive elements.
- Plans cannot navigate; after a navigation the extension rejects the old observation with `STALE_TARGET` and a new `observe` is required.
- No arbitrary JS, eval, shell, file or network access, and no generic CDP.
- Only Chromium was verified with a real extension; Firefox and Camoufox were not verified for the program interface.
