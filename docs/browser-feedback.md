[English](en/browser-feedback.md) · [本机程序接口](local-actions.md) · [协议](protocol.md)

# 浏览器动作反馈

先看动作回执，再看页面是否给出了所需结果。点击只证明事件已派发。只有核对目标状态或业务回执后，才能报告保存成功。网页标题、提示、可见文本和截图都来自不可信的页面。

## 从请求到下一次决策

外部客户端和浏览器原生侧栏都走同一个 `bin/mcp-server.mjs`。侧栏通过 ACP 注入会话专用的 MCP 服务，可在发送前额外读取用户选择的页面。这次分享和动作后的观察分开计数。

| 环节 | Mori 的原有实现 | 本次处理 |
|---|---|---|
| 观察 | `lib/observe.mjs` 对快照做脱敏、压缩、分页和差量。短引用绑定到任务、页面与框架的最新观察 | 复用原来的差量基线。页面、版本、范围或视口不匹配时，常规观察可返回全量。动作后的原文档已失效时先报告错误 |
| 规划 | 同页已知步骤用 `sequence`。有分支、等待或提取时用 `run` 的受限数据计划。需要细节时查[步骤定义](local-actions.md#run) | 保留本地执行与单步回执。计划可明确要求完成后附一次新观察 |
| 定位 | 宿主固定任务页和版本。扩展按引用或唯一名称定位，复查焦点、可见性、遮挡和移动。开放的 Shadow DOM 可遍历，iframe 需指定框架 | 观察沿用原页面和框架标识。失焦、重名、旧引用或文档替换都不能改用猜测的目标 |
| 执行 | Chromium 用现有扩展和调试器。Firefox 使用已有 DOM 操作，Camoufox 按既有能力使用原生输入。费用确认、手动停止、模态检查和断线防重放由原通道处理 | 点击前开始记录可见输出区域的变动，派发后立即取回一个布尔值。既不收集字段原值，也不引入新权限 |
| 等待与反馈 | 动作本身可附观察。以前序列推迟读页后，末步快照可能跳过等待。普通点击也可能错过同步结果，或先读到异步中间态 | 复用同一次读页等待 DOM 安静。页面仍忙时报告待核实，按需再读。只在语义观察不足时请求截图 |

## 如何调用

已知同页步骤时，模型一次给出计划。下面的序列在点击后只读一次页面。

```json
{"action":"sequence","operations":[{"action":"fill","name":"项目名称","text":"青松"},{"action":"click","name":"保存草稿"},{"action":"snapshot"}]}
```

需要分支或带幂等编号的操作时，先用 `observe` 或导航附带的观察确认目标。下面假设 `e7` 是当前任务页刚观察到的按钮，实际使用时必须换成返回的引用，操作编号须由调用方生成。

```json
{"action":"run","operationId":"example-order-1","observation":true,"plan":{"version":1,"steps":[{"action":"click","ref":"e7"}]}}
```

- `run` 默认只返回计划回执。设为 `observation: true` 后，新运行完成时再读一次。已停止、等待确认或重复提交的计划不会据此发起新读取。需要最新状态时用 `result`。结果中的页面内容不写入操作日志。
- 普通点击和序列的点击反馈会等待 45 毫秒的 DOM 安静期。点击已经更新可见的输出区时，立即开始计算安静期。没有信号时保留原先的 180 毫秒或多步操作的 360 毫秒初始等待。页面仍在变化时另留最多 45 毫秒，总预算封顶 420 毫秒。浏览器后台计时器节流、调度和消息传输会增加实际耗时。
- `observation.settle` 提供 `reason`、`pending`、`changed` 和 `elapsedMs`。`quiet` 表示观察到变化后安静，`no_change` 表示窗口内没看到有效变化。`busy` 表示仍有可见的 `aria-busy="true"` 区域，`deadline` 表示耗尽等待预算。后两种的 `pending` 为真。如果先观察到可见区域繁忙，之后标记清除并安静下来，`busyCleared: true` 会明确报告这次变化。它不代表保存成功。先看 `observation.alerts` 和正文，结果充分就直接答复。序列中的 `wait` 只用于等待指定控件就绪。旧适配器或无需等待的读取可能没有这个对象。
- 页面没有声明忙碌、异步结果来得很晚、后台动画持续变化时，通用等待不能证明业务已完成。已知目标状态时用 `waitFor`、`expect` 或只读复查。观察失败保留执行回执，请勿重放写入。显式快照仍可分页。紧凑的序列末步快照会带有限正文，完整快照保留原预算。

宿主常驻并管理任务页、内存引用和回执。客户端可以短时连接。断线或跨会话后重新确认身份和页面，切勿跨任务保存引用。操作日志只保留恢复所需的摘要。宿主重启后按 `receipt_lost` 处理旧编号。普通观察优先使用有效差量，视口变化或基线不可用时允许完整读取。常驻的任意脚本解释器、跨轮 DOM 句柄、内核接管和新的截图后台服务都不在本次范围内。

## 来源和边界

- [gaocegege 的文章](https://gaocegege.com/Blog/genai/browser-use-evolution) 采用 CC BY-NC-SA 3.0。本文只借鉴按轮次分析浏览器操作的方法。关于 Codex App 与 ego lite 的内容仅作架构对照，未使用其图文或私有实现。
- [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/LICENSE) · [NOTICE](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/NOTICE) · [LICENSE-STATUS](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/LICENSE-STATUS.md) · [THIRD_PARTY_NOTICES](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/THIRD_PARTY_NOTICES.md)。第一方 MIT，Copyright (c) 2026 MiniMax Code。参考版本 `83d6ef8` 的 [browser-core 0.2.1](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core/package.json) 和 [agent-tools 0.2.1](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/agent-tools/package.json)。[startClickEffectProbe / finishClickEffectProbe](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core/src/browser-actions.ts#L809-L880) 的派发前监听和派发后取回改写在 [dom-quiet.js](../adapters/shared/dom-quiet.js)。Mori 用隔离世界的闭包，仅关心可见输出变化，清理时断开监听，保留超时清理。未引入其 CDP 传输、页面全局状态或字段值采集。
- MiniMax 的 [observePage / observationReadFailure](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/agent-tools/src/desktop/local-browser-observe.ts#L35-L103) 启发了回执和读页错误的分离。这里沿用 Mori 原有的 `result`、`observe` 和取消逻辑，避免额外固定停顿。[serializeSemanticTreePage](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core/src/browser-semantic-serializer.ts#L81)、[strictFailure / retryUntilOk](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core/src/program/actionability.ts#L60) 和 [createBrowserProgramExecutor](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/local-runtime-v2/src/service/browser-use/program/program-executor.ts#L66) 仅作对照。其会话对象、工作线程与桌面运行时依赖无法直接用于三端 WebExtension。未引入它的 Pi、沙箱、QuickJS、媒体库或构建产物。
- [browser-use 1.0.11](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/pyproject.toml) 的 [PROBE_JS](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/browser_use/ax.py#L109-L143) 中同值属性写入的过滤判断移植至 [meaningful](../adapters/shared/dom-quiet.js)。[AxHelpers.settle](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/browser_use/ax.py#L408) 和 [state](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/browser_use/ax.py#L490) 的等待与后续读页衔接仅作设计参考。保留真实样式变化，排除 Mori 自身覆层，增加开放影子根与忙碌状态检查。[MIT](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/LICENSE)，Copyright (c) 2024 Gregor Zunic。
- 复核了 [1.0.12 发布标签](https://github.com/browser-use/browser-use/blob/6cc0b70b6d20d43d41d20fd9c30e4e4888c78feb/browser_use/ax.py#L109) 与 [主线 fb2d8d0](https://github.com/browser-use/browser-use/blob/fb2d8d0d31b2ad1203c291c9f304a53e833d360f/browser_use/ax.py#L447)。同值判断仍在，主线另有可见文本过滤。[1.0.11](https://github.com/browser-use/browser-use/blob/f109c3840bbbc707277928d5ffc0b3d3626f261b/pyproject.toml#L19) 和 [主线](https://github.com/browser-use/browser-use/blob/fb2d8d0d31b2ad1203c291c9f304a53e833d360f/pyproject.toml#L19) 分别锁定 browser-harness 0.1.14 与 0.1.16。未引入 Python REPL、网络监听或守护进程。Mori 继续使用既有的 dom-accessibility-api、MCP 与 ACP SDK。依赖和版权见[第三方声明](../THIRD_PARTY_NOTICES.md)。
- MIT 声明随共享源码和三个扩展的 `page-tools.js` 分发。更新时核对上面的固定版本、文件级许可、DOM 过滤、取消和版本回退。运行 `npm run check`、`node tests/action-feedback.mjs` 和三个内核的真实回归。性能对照应单列真实模型、脚本、首次动作和最终回答。
