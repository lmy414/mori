# Mori Third-Party Notices

## Runtime Dependencies

### [MiniMax Code Browser Core](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core)

Copyright (c) 2026 MiniMax Code. The [original files](vendor/minimax-code/core.json) retain their [MIT license](vendor/minimax-code/LICENSE). The built Node module includes the complete license, NOTICE, license status and third-party notices. See [Browser Core integration](docs/en/browser-core.md) for the module selection and local changes.

### [Tone UI](https://github.com/realchendahuang/tonenote) 1.2.0

Copyright (c) 2026 ToneNote Contributors. Distributed under the [MIT license](https://github.com/realchendahuang/tonenote/blob/652f27266f34cb5855da3d5f0301caec8214b20f/LICENSE). Each extension contains `vendor/tone-LICENSE.txt`.

Mori imports the official web distribution from [tone.css](https://tonenote.chendahuang.com/packs/tone/tone.css), [tone-vanilla.js](https://tonenote.chendahuang.com/packs/tone/tone-vanilla.js) and [tone-sdk.js](https://tonenote.chendahuang.com/packs/tone/tone-sdk.js). All three files identify themselves as 1.2.0. The repository pins these files under `adapters/shared/tone/` with SHA-256 checksums. The extension loads only local code.

The sidebar, settings and legacy panel use Tone component styles, motion, notifications, focus management and keyboard behaviors. Mori implements the conversation, agent controls and workspace logic. The picker and automation overlay use a subset of the theme tokens in closed shadow roots.

### [MiniMax Code Browser Programs](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967)

Copyright (c) 2026 MiniMax Code. The host package includes the [MIT license](vendor/minimax-code/LICENSE), [NOTICE](vendor/minimax-code/NOTICE), [license status](vendor/minimax-code/LICENSE-STATUS.md), [third-party notices](vendor/minimax-code/THIRD_PARTY_NOTICES.md) and [file manifest](vendor/minimax-code/programs.json). The source files retain their upstream terms. See [integration notes](docs/en/browser-programs.md) for the selected code and local changes. The [model guide](lib/browser-use/guide.md) adapts MiniMax Code’s Browser Skill, program declarations and six examples under the same MIT license. See the [guidance manifest](vendor/minimax-code/guidance.json) and [adaptation notes](docs/en/browser-guidance.md).

The Node Worker loads `quickjs-emscripten` 0.31.0 from npm. Its [two MIT notices](vendor/quickjs-LICENSE.txt) cover the binding and the QuickJS engine. The original [runtime](vendor/minimax-code/packages/local-runtime-v2/THIRD_PARTY_NOTICES.md) and [TUI](vendor/minimax-code/packages/tui/THIRD_PARTY_NOTICES.md) notices describe the wider upstream project.

### Browser feedback

The [action feedback source notes](docs/en/browser-feedback.md) identify the adapted portions of [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/LICENSE) (MIT, Copyright (c) 2026 MiniMax Code) and [browser-use](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/LICENSE) (MIT, Copyright (c) 2024 Gregor Zunic). Their permission and warranty notices are retained in [dom-quiet.js](adapters/shared/dom-quiet.js) and in each extension's bundled page tools.

### Other runtime libraries

- `@agentclientprotocol/sdk`: Agent Client Protocol client and proxy (Apache-2.0).
- `@modelcontextprotocol/sdk`: Official Model Context Protocol server and stdio transport (MIT).
- `zod`: Schema definition and input validation for MCP tools (MIT).
- `ws`: Local WebSocket server and client for the broker (MIT).
- `marked` (MIT) and `highlight.js` (BSD-3-Clause): Markdown parsing and code highlighting in the sidebar. The extensions include both licenses in `vendor/`.
- `dom-accessibility-api`: Accessible name and description computation (MIT). Built browser extensions bundle its output together with its original license file.
- `@medv/finder` (MIT) generates unique CSS selectors for the web element picker. Its license is in `vendor/finder-LICENSE.txt`.
- `extract-zip` (BSD-2-Clause) extracts verified Windows ACP distributions on the local host.

### [MiniMax Code CoreTransport](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/tui/src/runtime/browser/headless-chrome-provider.ts#L1605-L1692)

Copyright (c) 2026 MiniMax Code. Mori uses the [original class](vendor/minimax-code/excerpts/CoreTransport.ts) and supplies its own extension connection. See the [source map and hashes](vendor/minimax-code/transport.json) and [MIT license](vendor/minimax-code/LICENSE). The host module includes the license and notices. The extension contains only Mori's transport adapter.

## Build & Test Dependencies

- `esbuild`, `web-ext`, `playwright-core`, `react`, `react-dom`, and `draft-js` are used only during local builds, linting, or regression tests and are not shipped inside browser extension packages.

## External Local Runtimes

- Chrome, Edge, Firefox, Camoufox, Python, and `marionette-driver` are installed locally by the user. The [Camoufox Python requirements](adapters/camoufox/requirements.txt) target engine version 156.
- ACP agents and adapters installed from the registry or supplied as local commands are separate downloads. Their respective licenses and service terms apply. See the [agent setup guide](docs/en/usage.md#shared-agent-conversations).

Refer to each package's bundled license file for full terms.
