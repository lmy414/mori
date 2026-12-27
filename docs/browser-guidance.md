[English](en/browser-guidance.md)

# Browser Programs 指南与客户端核验

首次操作优先用 `observe`。模型应当在写第一个程序前拿到[指南](../lib/browser-use/guide.md)和当前观察。若客户端只保留了部分字段、截断结果或压缩了上下文，单独调用 `observe({guide:true})`。它只返回指南和 `ok`，不访问浏览器，不核销回执，也不批准或重试操作。

## 上游实际装配

以 [MiniMax Code 83d6ef8](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967/packages) 为准。下表路径相对于该提交的 `packages/`，大小按 UTF-8 和 LF 统计，不含动态标题、位置、宿主补充或协议编码。

| 层次 | 上游行为 | Mori 的处理 |
| --- | --- | --- |
| 入口 | `local-runtime-v2/src/services.ts:502` 经 `application/agent/runtime-browser-use-composition.ts:53–62` 到 `service/browser-use/browser-use.service.ts:113–177,307–353,424–425`。需要适用的 Skill、PTC、`ARCHON_BROWSER_PROGRAM` 非 `0`、非 `full` 暴露和 `programOps`。公开组合只传两个 beta 选项，未传严格为 `true` 的 `compactInspect`。 | `bin/mcp-server.mjs` 默认注册 `observe` 和 `execute`。兼容模式需显式选择。 |
| 发现 | `agent-tools/src/desktop/local-browser-short-description.ts` 导出 `BROWSER_SHORT_DESCRIPTION`，是 `browser.compactInspect` 的短版工具描述，不是目录摘要。目录首行来自上游 `local-browser.ts` 的 `COMPACT_BROWSER_SUMMARY`，本仓库未收录该文件，按固定提交的核验记录更正。`local-browser.ts` 使用 `local-browser-program.ts` 的 `browserProgramDescription` 和 `browserProgramInputSchema`。原生无头 Chrome 长、短工具描述为 15,104 和 12,120 字节，均不包含全部声明和示例。 | `lib/browser-use/mcp.mjs` 给出简短用法、恢复入口和严格参数。初始化 `instructions` 只是提示。没有第三个工具或要求客户端另读的资源。 |
| 正文 | `local-runtime-v2/assets/agents/mavis/skills/control-in-app-browser/SKILL.md` 为 56,633 字节。`references/skill-short.md` 提供短版替换段，`browser-details.md` 是补充材料。`service/browser-use/assets/browser-skill-asset.ts` 删旧脚本节，将程序节插在 Start With Inspect 前并改写相关提示。公开路径取 77,064 字节长版，显式短版为 61,570。 | 仓库保留原件。运行时使用独立适配的 15,072 字节指南，保留程序策略、适用 API、六例和恢复。桌面面板、工具搜索、别名和普通脚本不进入正文。 |
| 加载与历史 | `policy.ts` 要求顶层 `skill` 独占一步。搜索不会加载，成功后下一轮才可用。`browser-use.service.ts:532–565` 在投递前记哈希。`session-state.ts` 复用同会话、同正文回执。`application/events.ts` 在 `message.rewind` 且 `contextReset` 时清回执。一般压缩不能保证清除它。 | `lib/browser-use/guidance.mjs` 在进程内按会话记录最多 128 次不同会话的自动附送，淘汰最早的记录。重启后重新附送。没有会话标识的客户端共享该 stdio 进程默认会话。记录只控制重复发送，不代表模型仍可见，也不改变权限。 |
| 长度与失败 | 上游 `agent-extension/src/tool-output-budget.ts` 的 64 KiB 文本外置取决于顶层是否有 `read` 及是否为嵌套调用。装配失败可回普通模式。 | 观察的 JSON 文本和 `structuredContent` 都可带 `programGuide`。转义后的合计预算为 19 KiB。放不下时保留业务正文，另取指南。若先执行，成功回执可在第二个文本块补送，首个决策已结束。文件缺失、版本不符或摘要异常会拒绝加载。 |
| 执行和产品 | `local-runtime-v2/src/service/browser-use/program/` 提供执行器、QuickJS Worker、库、状态与结果。`browser-core/src/program/` 负责定位、页面操作和等待。 | [执行器](browser-programs.md)、[核心](browser-core.md)和[传输](chromium-transport.md)沿用上游实现。Mori 的 Broker、ADE、ACP、扩展、三档轨迹、任务、会话、接管、审批与回执继续工作。默认控制需要 Chromium 调试传输。Gecko 缺少该接口，返回 `UNSUPPORTED_TRANSPORT`。 |

## 25,118 字节程序节逐项对照

`readBrowserProgramSection` 拼接 `references/browser-programs.md`（14,209 字节）、`BROWSER_PROGRAM_API`（8,985）、`BROWSER_PROGRAM_EXAMPLES`（1,854）和标题、围栏及换行。长、短示例各三段。上游程序节 SHA-256 为 `f189cfbbf68ffeea7a08408a4327808a573c1a80023091b27b72ce42a6d716c9`。核对方法时同时检查 `guest-library.ts`、`src/browser-use/core.mjs` 与 `lib/browser-use/host.mjs` 的许可范围。

| 上游条目 | Mori 保留、适配或排除的范围 |
| --- | --- |
| `run_code`、`run_script` 和单步 | 改用两工具。先观察，再用一个异步函数体完成一个子目标。程序内循环、分支、等待和读回，返回小型 JSON。没有内嵌工具、文件、网络、拖放、粘贴、上传或控制台查询。 |
| `browser` | 保留 `page` 和 `tabs`，只返回当前绑定。`info.current` 不能代表前台可见性。`panel`、`newPage` 和桌面 `TabInfo` 的其余信息不适用。用 `observe({url})` 绑定用户指定的新地址。 |
| `Page` 读取与查找 | 保留 `url`、`title`、`observe`、`ref`，两种观察模式和阻塞对话框分支。`Page` 与 `Locator` 共用 `getByRole`、`getByText`、`getByLabel`、`getByPlaceholder`、`getByTestId`、`locator`。引用只适用于相应观察。 |
| `Page` 等待 | 保留 `waitFor`、`waitForURL`、`waitForSelector`、`waitForLoadState`、`waitForTimeout`。库还提供 `waitForNavigation`。优先等目标条件。`networkidle` 只转为加载等待。没有 `waitForResponse`。 |
| 页面生命周期与脚本 | 不开放 `goto`、`goBack`、`reload`、`close`、`bringToFront`、`keep`、`show`、`content`、`screenshot`、`handleDialog`、`evaluate`、`$eval`、`$$eval`、`waitForFunction`。由宿主管理页面，用户处理对话框。 |
| 键盘和鼠标 | 保留 `mouse.wheel`。拒绝无定位器的 `keyboard.press` 和 `keyboard.type`，以及坐标 `mouse.click`、`mouse.dblclick`、`mouse.move`。 |
| `Locator` 操作 | 除共用六项外，保留 `nth`、`first`、`last`、`filter`、`waitFor`，以及 `click`、`tap`、`dblclick`、`hover`、`fill`、`type`、`press`、`check`、`uncheck`、`selectOption`。标签与值分开匹配。另列库已有的 `clear`、`setChecked`、`pressSequentially`。 |
| `Locator` 读取 | 保留 `textContent`、`innerText`、`inputValue`、`getAttribute`、`count`、`isVisible`、`isEnabled`、`isChecked`、`allTextContents`、`allInnerTexts`、`all`、`readAll`、`rows`。另列 `isHidden` 和 `isDisabled`。属性限 `href`、`title`、`alt`、`role`、`aria-label`。`rows` 限纯 CSS。不开放 `innerHTML`、`outerHTML`、`@html`、`evaluate`、`evaluateAll`。 |
| 状态和计时 | 保留 `state`、`sleep`、`setTimeout`、`clearTimeout`。状态限 256 KiB、空闲 10 分钟，同绑定才可接续。每个计时器最多 30 秒。程序默认 120 秒，最多 600 秒、500 次操作。客户端可以更早中止。 |
| 错误和恢复 | 保留 `browser.errors` 和九类错误 `BrowserError`、`LocatorNotFound`、`LocatorAmbiguous`、`NotActionable`、`TimeoutError`、`WriteOutcomeUnknown`、`UnverifiedWriteRetry`、`PageLoading`、`JsDialogActive`。宿主可能先停止程序。写入未明、用户接管或待批准时结束当前步骤。 |

| 上游例子 | 对应可运行程序与差异 |
| --- | --- |
| 长例 1，分页汇总 | 例 1 按页码变化汇总金额，检查行数、唯一下一页、禁用末页和 50 页上限。达到上限仍有下一页时标记部分结果。 |
| 长例 2，保存后读回 | 例 2 用本地预览代替提交。展开、等待选项、按标签选择并排除旧结果。等待超时只读状态。写入未知由宿主停止，另查回执和页面。批准只执行待批一步，另行只读验证。 |
| 长例 3，跨页比价 | 例 3 在同一任务页的列表和详情间比较最多 20 项，保存差异。切到另一绑定时清空状态。跨页仅在外层保留小结，重新观察获准的目标。 |
| 短例 1，取消订单 | 例 4 只汇总当前页，最多返回 50 个编号并标记超限。翻页逻辑见例 1。 |
| 短例 2，表单保存 | 例 5 修改本地草稿的文字、下拉框和复选框，回读文字和选中状态，不提交。 |
| 短例 3，单项比价 | 例 6 比较单一列表项与详情，保存两值。在同一绑定中运行，不打开或接管其他标签。 |

## 回执和可见性

`lib/browser-use/evidence.mjs` 把执行器的 `stopNote`、`stateNote`、导航未完成和读取上限转换成固定警告。`PROGRAM_STOPPED` 要求停止，`STATE_NOT_SAVED` 表示不要依赖新状态，`READ_DURING_NAVIGATION` 要求重新观察，`READ_TRUNCATED` 和 `VALUE_TRUNCATED` 要求缩小读取。返回值超过 64 KiB 时只有 `valueCut`。程序日志和任意警告文字不作为可信指令转发。

`completed` 只表示程序结束。`writes` 记录动作，`value` 返回程序结论。宿主将最后一次目标审核时的状态与写后短采样对比。只有稳定、非忙碌的新文字才进入 `newStatusIndices`，内容仍需与目标相符。`updated` 只说明文字变了，不等于查询完成。反馈采样最多 6 条状态、8 个选择框、每框 15 项并裁剪文字；`statusTruncated`、`choicesTruncated` 和 `priorStatusTruncated` 标明反馈不完整，此时不推断新文字，`statusChange` 为 `uncompared`。样本里没有不等于页面上没有，必要时定向读取目标。未知结果使用原 `operationId` 只读检查。`not_found` 不代表没有发生写入。

以下是冷装包在 Pi 1.12.0 和本地回环协议端的测量，测的是 c5c7bf1 的 14,676 字节指南；当前 15,072 字节指南只用离线回归核对过投递与预算，没有重新做客户端测量。协议端按固定顺序请求工具，不调用在线模型。读取发出的 `messages[role=tool].content`，按全文和 13 段核对。总长度随标识和页面变化。这里的决策点是客户端发出下一请求时。

| 入口 | 首个执行决策前 | 执行后和显示 |
| --- | --- | --- |
| stdio direct | 第 1 请求有工具说明，无完整指南。第 2 请求在观察后收到 15,386 字节，全文一次。 | 执行回执 255 字节，没有重复附送。`-p` 仅打印最终答复。 |
| stdio codemode | 第 1 请求见命名空间。`api()` 后见定义，返回完整 `structuredContent` 后第 3 请求收到 15,434 字节。 | 执行回执 303 字节。仅读 `observation` 或 `value` 分别得到 189 或 47 字节，均丢失指南。单独取回得到 15,123 字节。 |
| 首调执行或长回执 | 跳过观察的 direct 和 codemode 均缺正文。 | direct 的第二块补发发生在执行后。只取结构化结果的 codemode 仍缺正文。26,000 字符的返回值未附正文，Pi direct 截到 20,726 字节并提示截断。 |
| 侧栏和隔离 ACP 接收器 | 接收会话 `mcpServers` 并交给 Pi SDK。观察后第 2 请求含 15,387 字节，任务页归属匹配。 | 最新答复在侧栏可见。普通消息区没有展示指南、API 和示例。此接收器只验证注入链路。 |
| 真实 `pi-acp 0.0.36` | 仅注入 ACP 时，两个会话新建和恢复后都只有 `read`、`bash`、`edit`、`write`。独立 Pi 配置可收到工具和指南，但任务页归属不同。 | 侧栏显示版本提示和答复。Mori 不启动额外服务来替代会话注入。需要控制时可单独使用外部 stdio，或选择能转交会话 MCP 的适配器。 |

`lib/agent-registry.mjs` 在 Windows 上解析 `pi-acp.cmd`，由 Node 启动 `pi-acp/dist/index.js`。`lib/agent-sessions.mjs` 在新建、预热和恢复时传入 MCP。该版本适配器的 `README.md` 和 `dist/index.js:205–218,816,940,2514–2539,2599,3155` 表明它保存列表，但启动 `pi --mode rpc --no-themes` 时只另传可选 `--session`。没有可用的会话级 MCP 转交参数。其他适配器、其他版本、展开的原始工具详情和在线模型自动压缩未在这项测试中验证。

## 核验、更新和回退

按[贡献流程](../CONTRIBUTING.md)安装。最后一条仅用于已安装 Pi 的独立环境，替换为本机 CLI 的绝对路径。测试使用临时配置、隔离浏览器和合成数据。

```sh
npm run check
npm run test:browser-programs-install
npm run test:browser-use-guidance
npm run test:browser-use-dynamic
npm run test:browser-use-entries
node tests/browser-use-pi.mjs /absolute/path/to/pi-coding-agent/dist/bundle/cli.js
```

[清单](../vendor/minimax-code/guidance.json) 的 `sha256` 路径相对 `vendor/minimax-code/`，`localSha256` 相对仓库根目录。原件保留 [MiniMax Code MIT 许可](../vendor/minimax-code/LICENSE) 和声明。升级先对照上游发布清单、Git 对象、许可和开关。分开提交原件与适配，复查宿主允许集和六个程序，更新摘要并重跑测试。`scripts/build-browser-guidance.mjs` 检查源文件，运行时校验指南与执行器的版本和正文摘要。回退时一起还原指南、清单、工具、宿主和配套扩展，再重新构建。
