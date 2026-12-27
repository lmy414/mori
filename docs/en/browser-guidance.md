[中文](../browser-guidance.md)

# Browser Programs guide and client checks

Start with `observe`. The model should have the [guide](../../lib/browser-use/guide.md) and the current observation before it writes the first program. If a client selects only some fields, trims a result or compacts its context, call `observe({guide:true})` alone. It returns only the guide and `ok`. It cannot access a browser, review a receipt, approve an action or retry a write.

## Upstream assembly

Paths below are relative to `packages/` in [MiniMax Code 83d6ef8](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967/packages). Sizes use UTF-8 and LF before dynamic titles, locations, host additions and wire encoding.

| Layer | Upstream behavior | Mori behavior |
| --- | --- | --- |
| Entry | `local-runtime-v2/src/services.ts:502` → `application/agent/runtime-browser-use-composition.ts:53–62` → `service/browser-use/browser-use.service.ts:113–177,307–353,424–425`. Requires the applicable Skill, PTC, `ARCHON_BROWSER_PROGRAM` other than `0`, exposure other than `full` and `programOps`. Public composition passes two beta options and omits the strict `compactInspect === true` flag. | `bin/mcp-server.mjs` registers `observe` and `execute` by default. Compatibility mode requires explicit selection. |
| Discovery | `agent-tools/src/desktop/local-browser-short-description.ts` exports `BROWSER_SHORT_DESCRIPTION`, the short tool description for `browser.compactInspect`, not a catalog summary. The catalog first line comes from `COMPACT_BROWSER_SUMMARY` in upstream `local-browser.ts`, which this repository does not vendor; this corrects the earlier attribution at the pinned revision. `local-browser.ts` uses `browserProgramDescription` and `browserProgramInputSchema` from `local-browser-program.ts`. The 15,104 and 12,120 byte headless Chrome descriptions omit the full declarations and examples. | `lib/browser-use/mcp.mjs` supplies brief guidance, recovery and strict parameters. Initialization `instructions` are hints. No third tool or separate resource is required. |
| Body | `local-runtime-v2/assets/agents/mavis/skills/control-in-app-browser/SKILL.md` is 56,633 bytes. `references/skill-short.md` supplies replacement sections and `browser-details.md` is supplementary. `service/browser-use/assets/browser-skill-asset.ts` removes the old script section, inserts programs before Start With Inspect and revises related instructions. The public path uses 77,064 bytes. Explicit compact mode uses 61,570. | Originals stay in the repository. The separate 15,072-byte guide carries program strategy, applicable APIs, six examples and recovery. Desktop panels, tool search, aliases and regular scripts are excluded. |
| Load and history | `policy.ts` requires the top-level `skill` to occupy its own step. Search does not load it. Use starts on a later turn. `browser-use.service.ts:532–565` records a hash before delivery. `session-state.ts` reuses a matching session and body. `application/events.ts` clears receipts on `message.rewind` with `contextReset`. Ordinary compaction need not clear them. | `lib/browser-use/guidance.mjs` tracks automatic offers for up to 128 distinct sessions in the process, evicting the oldest. Restarting resets offers. Clients without a session identifier share the stdio process default. An offer suppresses repetition. It proves neither visibility nor authorization. |
| Size and failure | The 64 KiB text externalization in `agent-extension/src/tool-output-budget.ts` depends on top-level `read` availability and nesting. Assembly errors can revert to ordinary mode. | Both observation JSON text and `structuredContent` can carry `programGuide`. The escaped inline budget is 19 KiB. A large result stays intact and the guide can be requested separately. An execution-first success can add a second text block after that decision. Missing, mismatched or modified guides fail to load. |
| Execution and product | `local-runtime-v2/src/service/browser-use/program/` supplies the executor, QuickJS Worker, library, state and results. `browser-core/src/program/` handles location, actions and waits. | The [executor](browser-programs.md), [core](browser-core.md) and [transport](chromium-transport.md) use upstream code. Mori keeps its Broker, ADE, ACP, extensions, three trajectory levels, tasks, sessions, takeover, approvals and receipts. Default control requires Chromium debugger transport. Gecko lacks it and returns `UNSUPPORTED_TRANSPORT`. |

## Mapping the 25,118-byte program section

`readBrowserProgramSection` combines `references/browser-programs.md` (14,209 bytes), `BROWSER_PROGRAM_API` (8,985), `BROWSER_PROGRAM_EXAMPLES` (1,854), headings, fences and line breaks. There are three worked examples and three short ones. The section SHA-256 is `f189cfbbf68ffeea7a08408a4327808a573c1a80023091b27b72ce42a6d716c9`. Compare methods with `guest-library.ts`, `src/browser-use/core.mjs` and the final permission checks in `lib/browser-use/host.mjs`.

| Upstream item | Mori coverage and limits |
| --- | --- |
| `run_code`, `run_script` and single steps | Observe first, then use one async function body per subgoal. Loop, branch, wait and read back locally. Return small JSON. No nested tools, files, network, drag, paste, uploads or console queries. |
| `browser` | Keep `page` and `tabs`, scoped to one binding. `info.current` does not imply visibility. No `panel`, `newPage` or other desktop `TabInfo` guarantees. Bind a new requested address via `observe({url})`. |
| `Page` reads and search | Keep `url`, `title`, `observe`, `ref`, both observation modes and the dialog branch. `Page` and `Locator` share `getByRole`, `getByText`, `getByLabel`, `getByPlaceholder`, `getByTestId`, `locator`. Refs belong to one observation. |
| `Page` waits | Keep `waitFor`, `waitForURL`, `waitForSelector`, `waitForLoadState`, `waitForTimeout`. The library adds `waitForNavigation`. Prefer target conditions. `networkidle` maps to a load wait only. No `waitForResponse`. |
| Page lifetime and scripts | Exclude `goto`, `goBack`, `reload`, `close`, `bringToFront`, `keep`, `show`, `content`, `screenshot`, `handleDialog`, `evaluate`, `$eval`, `$$eval`, `waitForFunction`. The host manages pages. The user handles dialogs. |
| Keyboard and mouse | Keep `mouse.wheel`. Reject untargeted `keyboard.press` and `keyboard.type`, and coordinate `mouse.click`, `mouse.dblclick`, `mouse.move`. |
| `Locator` actions | Beyond the shared six, keep `nth`, `first`, `last`, `filter`, `waitFor` and `click`, `tap`, `dblclick`, `hover`, `fill`, `type`, `press`, `check`, `uncheck`, `selectOption`. Match labels and values separately. Include existing `clear`, `setChecked`, `pressSequentially` helpers. |
| `Locator` reads | Keep `textContent`, `innerText`, `inputValue`, `getAttribute`, `count`, `isVisible`, `isEnabled`, `isChecked`, `allTextContents`, `allInnerTexts`, `all`, `readAll`, `rows`. Add `isHidden` and `isDisabled`. Attributes are limited to `href`, `title`, `alt`, `role`, `aria-label`. `rows` requires plain CSS. Exclude `innerHTML`, `outerHTML`, `@html`, `evaluate`, `evaluateAll`. |
| State and timers | Keep `state`, `sleep`, `setTimeout`, `clearTimeout`. State lasts up to 10 idle minutes and 256 KiB in one binding. Timers are capped at 30 seconds. Programs default to 120 seconds with a 600-second and 500-operation ceiling. Clients may interrupt earlier. |
| Errors and recovery | Keep `browser.errors` and nine classes `BrowserError`, `LocatorNotFound`, `LocatorAmbiguous`, `NotActionable`, `TimeoutError`, `WriteOutcomeUnknown`, `UnverifiedWriteRetry`, `PageLoading`, `JsDialogActive`. The host may stop the program first. Stop on uncertain writes, takeover or pending approval. |

| Upstream example | Runnable example and changes |
| --- | --- |
| Worked 1, pagination | Example 1 waits for a new page number, totals amounts, checks row counts and unique Next, stops on a disabled last control and marks outstanding pages at 50 as partial. |
| Worked 2, save and verify | Example 2 uses a local preview. Expand, wait for an option, select by label and exclude old results. A wait timeout leads to a read. The host stops uncertain writes. Check the receipt and page separately. Approval runs one pending step and needs separate verification. |
| Worked 3, compare pages | Example 3 compares up to 20 list and detail views in one task page and saves mismatches. Rebinding clears state. Carry only a short conclusion outside the program when observing another authorized page. |
| Short 1, canceled orders | Example 4 limits the summary to one page and flags more than 50 IDs. Example 1 covers pagination. |
| Short 2, save a form | Example 5 edits draft text, a select and a checkbox. Read back text and checked state without submitting. |
| Short 3, one comparison | Example 6 compares one list item with its detail and stores both values in one binding without taking another tab. |

## Receipts and visibility

`lib/browser-use/evidence.mjs` maps executor `stopNote`, `stateNote`, navigation and read limits to fixed warnings. Stop on `PROGRAM_STOPPED`. Disregard new state on `STATE_NOT_SAVED`. Observe again on `READ_DURING_NAVIGATION`. Narrow partial reads on `READ_TRUNCATED` or `VALUE_TRUNCATED`. Above 64 KiB, `valueCut` replaces the return value. Guest logs and arbitrary warning strings are excluded from trusted guidance.

`completed` describes program completion. `writes` records actions and `value` carries the conclusion. The host compares status at the last target review with a bounded sample after writing. Only stable, non-busy new text qualifies for `newStatusIndices`. Check relevance to the goal. `updated` only means the text changed, not that the query finished. Feedback samples at most 6 status texts, 8 selects, 15 options each and clips text; `statusTruncated`, `choicesTruncated` and `priorStatusTruncated` mark an incomplete sample, where no new text is inferred and `statusChange` is `uncompared`. Missing in a sample is not absent, so read the target directly. Inspect an unknown result read-only with its original `operationId`. A `not_found` receipt cannot rule out a write.

These measurements used a clean package install, Pi 1.12.0 and a deterministic loopback protocol responder, against the 14,676-byte guide of c5c7bf1. The current 15,072-byte guide has only offline coverage of delivery and budget, with no repeated client measurement. No online model was involved. Compare outgoing `messages[role=tool].content` against the complete guide and 13 sections. Sizes vary with identifiers and pages. The decision point is the outbound request for the next step.

| Route | Before the first execution decision | After execution and display |
| --- | --- | --- |
| stdio direct | Request 1 has tool descriptions only. Request 2 after observation has 15,386 bytes and one full copy. | The 255-byte execution receipt adds no copy. `-p` prints the final reply. |
| stdio codemode | The namespace appears first, then definitions after `api()`. Returning all of `structuredContent` delivers 15,434 bytes on request 3. | Execution adds 303 bytes. Selecting only `observation` or `value` yielded 189 or 47 bytes without guidance. Explicit recovery yielded 15,123 bytes. |
| Execution first or large result | Neither direct nor codemode has the full guide when skipping observation. | Direct receives the second block after execution. Structured-only codemode still misses it. Pi direct trimmed a 26,000-character result to 20,726 bytes including its notice. Mori added no guide. |
| Sidebar and isolated ACP receiver | Forwards session `mcpServers` to Pi SDK. Request 2 after observation has 15,387 bytes. The page belongs to the conversation. | The latest reply is visible. The guide, API and examples do not appear in the regular transcript. This receiver tests the injection path. |
| Installed `pi-acp 0.0.36` | ACP injection alone produced only `read`, `bash`, `edit`, `write` in two new and two restored conversations. A separate Pi configuration exposed tools and guidance under separate ownership. | The sidebar displays a compatibility notice and reply. Mori starts no fallback service. Use external stdio independently or an adapter that forwards session MCP settings. |

On Windows `lib/agent-registry.mjs` resolves `pi-acp.cmd` to Node running `pi-acp/dist/index.js`. `lib/agent-sessions.mjs` supplies MCP on creation, preheat and restoration. The adapter README and `dist/index.js:205–218,816,940,2514–2539,2599,3155` show that it stores the list but launches `pi --mode rpc --no-themes` with only an optional `--session`. This version has no supported session MCP forwarding option. These checks do not cover other adapters or versions, expanded raw tool details or automatic compaction in an online model session.

## Verification, updates and rollback

Install per [CONTRIBUTING](../../CONTRIBUTING.md). The last command requires a local Pi installation. Substitute the absolute CLI path. Tests use temporary settings, isolated browsers and synthetic data.

```sh
npm run check
npm run test:browser-programs-install
npm run test:browser-use-guidance
npm run test:browser-use-dynamic
npm run test:browser-use-entries
node tests/browser-use-pi.mjs /absolute/path/to/pi-coding-agent/dist/bundle/cli.js
```

In the [manifest](../../vendor/minimax-code/guidance.json), `sha256` paths start at `vendor/minimax-code/` and `localSha256` paths at the repository root. Originals retain the [MiniMax Code MIT license](../../vendor/minimax-code/LICENSE) and notices. Check release inventory, Git objects, license and mode switches before updating. Commit originals and adaptations separately, review host permissions and all six programs, update digests and rerun checks. `scripts/build-browser-guidance.mjs` checks source bytes. Runtime checks the guide digest and executor revision. Roll back the guide, manifest, tools, host and matching extension together and rebuild.
