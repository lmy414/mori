<p align="right"><strong>English</strong> · <a href="../isolated-trial.md">简体中文</a></p>

# Isolated trial entry

Double-click `scripts\isolated-trial.cmd` (or run `node scripts/isolated-trial.mjs` in the project root) and the local sample runs in an isolated environment: a private browser, a private service, a private page and a private state directory, all started by this run and all reclaimed by it.

By default it only runs the local sample (`observe -> run -> result`) and never touches a real site or account.

## Start

| How | What it does |
| --- | --- |
| Double-click `scripts\isolated-trial.cmd` | Runs the local sample headless, prints the receipts and exits |
| Double-click `scripts\isolated-trial-watch.cmd` | Opens a visible isolated browser, runs the sample once and stays open for manual viewing |
| `node scripts/isolated-trial.mjs` | Same as the first launcher |
| `node scripts/isolated-trial.mjs --watch` | Same as the second launcher |
| `node scripts/isolated-trial.mjs --watch --manual` | Visible browser, no automatic run, opens the page and prints the manual steps |
| `npm run trial:isolated` | Same as the first command |

Options: `--tier full|reduced|off` (preset the trajectory tier in the private profile), `--chrome <path>`, `--dir <path>` (run directory, kept afterwards), `--keep`, `--headless` (no window even with `--watch`, for automated checks only).

## Preconditions

A missing precondition is reported clearly; this entry never installs or builds anything:

- Node.js 22.19 or newer.
- `npm ci` has been run in the project root (`playwright-core` and `ws` are needed).
- The local build output `adapters/chromium/extension` exists; run `npm run build` first otherwise.
- A Chromium-based browser that loads unpacked extensions. The Chromium that ships with `playwright-core` is tried first, then the installed Chrome and Edge; `--chrome` or `EMAO_BROWSER_CHROME` overrides that.

## What stays isolated

- The browser uses a separate profile inside a temporary directory, and the extension is a private copy with `key` and `nativeMessaging` removed, so it never contacts the native host.
- The service runs in-process with its own state directory and listens on `127.0.0.1` only; the daily state directory is neither read nor written.
- The page is `scripts/trial-page.html` from this repository and listens on `127.0.0.1` only.
- The endpoint token goes into the private profile and is never printed; no secret appears in the logs.
- No debug switches: no `--enable-unsafe-extension-debugging`, `--no-sandbox`, `--disable-web-security` or similar.
- No credentials, no sign-in, no daily browser, no mouse, no global configuration.

## Watching the three tiers, stopping and resuming

Open the visible isolated browser with `scripts\isolated-trial-watch.cmd` (or `--watch` / `--watch --manual`), then:

- **Three tiers**: open `chrome-extension://<extension id>/options.html` -> "Browser automation" -> "Trajectory" and pick full animation / reduced animation / trajectory animation off. The side panel has the same setting, and the entry prints the extension id.
- **Stop**: the red stop key at the bottom centre of the page. It uses the real cancel channel, aborts in-flight requests and pauses the browser, and every tier keeps it.
- **Resume**: the "Resume page actions" button in the side panel or the settings page.
- **Open the side panel**: click the extension icon in the toolbar.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The sample completed and its receipt was verified |
| 2 | The sample stopped, was cancelled, waits for a confirmation or was never verified |
| 1 | An error, including a missing precondition |
| 130 | Cancelled with Ctrl+C |

Every case closes only the browser, service, page and temporary directory this run started; it never kills another process and never shuts down a service it did not start.

## Limits

- Chromium-based browsers only; there is no Firefox or Camoufox entry.
- The visible mode has not been verified automatically on a desktop; all verification here ran headless.
- Cross-origin iframes and native `confirm()` / `alert()` are not verified on a real page.
- The sample page is the same one `scripts/trial.mjs` serves; the trial entry itself is still `npm run trial`, which needs a browser you connected yourself.

Self test: `npm run test:isolated-trial` (headless; covers success, a missing precondition, an abort, the manual mode, a preset tier and an untouched daily state directory).
