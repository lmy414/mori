<p align="right"><a href="en/browser-programs.md">English</a> · <strong>简体中文</strong></p>

# 在本机运行 Browser Programs

`npm run build` 会生成本机模块 `lib/browser-use/programs.js` 和相邻的 `browser-program-worker.js`。两者都在 Node.js 中运行。外部 MCP 和原生侧栏的 [`execute`](mcp.md#默认工具) 共用此执行器。Mori 在宿主侧处理任务、审批、回执和会话历史。

按[贡献流程](../CONTRIBUTING.md)安装依赖，再运行以下命令。最后一项会从 npm 公共源安装打包后的依赖，需要联网。

```sh
npm run test:browser-programs
npm run check
npm run test:browser-programs-install
```

以下示例从项目根目录运行。保存为 `.mjs` 文件后用 Node.js 执行。

```js
import { createBrowserPrograms } from './lib/browser-use/programs.js';

const programs = createBrowserPrograms();
const report = await programs.run({ sessionId: 'fixture', input: { code: 'return 6 * 7' } });
console.log(report.programmatic.data.value); // 42
programs.clear();
```

## 宿主边界

宿主提供可信的 `sessionId`、可选的 `turnId`、`signal` 和 `runOp(op, signal)`。只有 `input` 来自程序调用方，字段为 `code` 和可选的 `timeout`（毫秒）。调用方不能指定文件、宿主函数或会话身份。每次调用创建一个独立 Worker 和 QuickJS 运行时。默认拒绝所有页面操作。

接入页面时，宿主必须校验每个操作、任务页、框架、权限和取消信号。成功时返回 `{ result: { ok: true, value, step } }`，失败时返回 `{ result: { ok: false, error, step } }`。写入结果未知时保留回执，先查证再决定下一步。专项里的宿主样例只验证操作协议。任务页执行见 [Browser Core 专项](browser-core.md#运行测试)。

同一会话同时只能运行一个程序。程序状态只保存在内存中，上限 256 KiB，空闲 10 分钟后清除。会话结束时调用 `clearSession(sessionId)`，关闭宿主时调用 `clear()`。这两个操作也会取消相关程序。程序状态与 Mori 的对话历史分开。

## 核对来源与更新

[来源清单](../vendor/minimax-code/programs.json)记录上游提交、包版本和逐文件 SHA-256。清单路径相对于 `vendor/minimax-code/`，与[上游](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967)一致。构建时逐项检查。MiniMax Code 第一方文件保留 MIT，依赖和单独声明见[第三方说明](../THIRD_PARTY_NOTICES.md)。

| 原文件或目录 | 使用范围 |
| --- | --- |
| `packages/local-runtime-v2/src/service/browser-use/program/` | 引入 10 个文件。仅调整 `guest-library.ts` 的 `Locator.selectOption`，保留显式标签匹配方式。`sha256` 记录原件，`localSha256` 记录修改后的文件。执行器调度 Worker，QuickJS 执行程序，guest API 发出操作。结果、计时、状态和语法定位沿用上游实现。 |
| `packages/local-runtime-v2/src/infra/async/settle.ts` | 异步收尾函数 `settleInBackground`。 |
| `packages/agent-tools/src/desktop/local-browser-program.ts` | 文件原样保留。构建只取第 19 至 21 行的限制和第 174 至 203 行的 `readBrowserProgramInput`，无需引入桌面工具定义。 |
| `src/browser-use/` 和 `scripts/build-browser-programs.mjs` | Mori 代码。提供会话生命周期、参数检查、独立 Worker 和脱敏警告。构建时将工作区导入指向上述代码。 |

升级时先查新提交的许可、发布清单和依赖。按同一路径复制上游原件，核对 Git 对象后更新摘要。单独审查导出符号、选取的行号和宿主适配。核对 `pnpm-lock.yaml` 与 Mori 锁文件里的 QuickJS 版本及完整性摘要，从实际安装的 `@jitl/quickjs-wasmfile-release-sync/LICENSE` 同步两份 MIT 声明。重跑上面的三项检查。回退时成组还原源码、构建、依赖和声明，再从干净目录构建。
