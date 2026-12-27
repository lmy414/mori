<p align="right"><a href="en/browser-core.md">English</a> · <strong>简体中文</strong></p>

# 验证 Browser Core

本机模块 `lib/browser-use/core.js` 把页面操作交给 MiniMax Code 的 `BrowserCoreSession.executeOp`。外部 MCP 和原生侧栏默认通过 [`observe` 与 `execute`](mcp.md#默认工具) 操作同一会话的受控任务页。

## 运行测试

按[贡献流程](../CONTRIBUTING.md)安装依赖。第一项运行上游选择器测试和本机权限检查。第二项启动独立 Edge，使用浏览器调试协议（CDP）访问拦截到本机的合成页面。Playwright 负责启动、传输和独立断言。页面操作由 Browser Core 发出。

```sh
npm run test:browser-core
npm run test:browser-core-edge
npm run test:browser-use-entries
npm run test:browser-use-dynamic
npm run check
```

设置 `EMAO_BROWSER_CHROME` 可指定 Chrome 或 Edge 可执行文件。设置 `EMAO_BROWSER_HEADED=1` 可观察窗口。测试覆盖语义观察、元素引用、动态菜单、表单、勾选、分页、更新后读值、模态遮挡、同名节点替换和滚动。测试传输只连接一个主框架，不能据此认定真实扩展或 Gecko 已兼容。

后两项浏览器专项使用独立的 Chromium 扩展、临时配置和本机合成页面。用 `MORI_EDGE_EXECUTABLE` 指定可加载测试扩展的浏览器。确定性的 ACP 代理通过原生侧栏调用 MCP，无需模型账号。入口测试检查轨迹、审批、接管、丢回执与会话接续。动态测试覆盖延后出现的控件和选项、标签和值冲突、同名控件替换、敏感字段变化和旧结果。侧栏测试在动画帧中检查最新回复的可见文字，区分代理完成和界面渲染。

## 接入约定

可信宿主用 `bindBrowserPage({ tabId, transport, authorize, beforePointerAction, readLiveFormState, reviewTarget })` 绑定一个任务页。每次调用 `runOp(op, signal)` 都要校验操作和页签。只有宿主的 `authorize` 明确返回 `true` 才可继续。宿主必须在传输时再次核对来源、页面身份、框架、接管和敏感操作。连接失效时调用 `dispose()`。宿主负责关闭传输，不关闭用户页面。

`tabs` 仅报告已绑定的页签。其他页面操作须携带一致的 `tabId`。拒绝任意求值、坐标点击、无定位器的键盘输入、文件和未开放的操作。URL 只接受不含凭据的 HTTP(S) 地址。当前模块仅供可信宿主调用。`lib/browser-use/host.mjs` 通过 `reviewTarget` 审核目标，处理敏感信息、用户确认、轨迹和回执。等待下拉选项期间仅做读取。实际选择前再次核对原节点、框架和审批信息。

## 来源和差异

[清单](../vendor/minimax-code/core.json)记录[固定提交](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core)的原始摘要和本地摘要。路径相对于 `vendor/minimax-code/`。构建校验所有文件，并把上游四份许可与声明放进本机模块。上游第一方文件保留 MIT。升级时先核对许可和依赖，按清单取回原件，再复查下列差异并重新运行测试。

| 文件 | 用途和改动 |
| --- | --- |
| `packages/browser-core/src/` | 取自 0.2.1 的 61 个源码文件。保留传输契约、语义快照、引用、动作检查、弹窗、写入记录和程序操作。排除普通脚本入口的 `browser-script-worker.ts`。 |
| `browser-core.ts`、`program/ops.ts`、`program/page-script.ts` | 从实际目标取出审批信息，指针移动或等待选项后重新核对目标身份和敏感字段。观察补充有界的可见状态和选项，并分别标明状态与选项采样被裁剪，不生成新的操作类型。 |
| `browser-form-state.ts` | 同步屏蔽支付、隐藏、文件和认证字段的值。 |
| `lib/browser-use/host.mjs`、`lib/browser-use/mcp.mjs` | Mori 接入层。模型说明参考[上游 Browser Programs](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/local-runtime-v2/assets/agents/mavis/skills/control-in-app-browser/references/browser-programs.md) 和 `local-browser-program.ts`，仅列受支持的调用。 |
| `program/types.ts`、`browser-extended-actions.ts` | 保留显式标签选择。程序只选可用选项，字符串仍优先匹配值。 |
| `browser-query.ts` | 通过 `nextOffset` 分页，只返回请求范围，避免把其他行写入临时文件。 |
| `program/page-script.ts` | 计算原生标签名称时排除标签关联的控件，避免选项文字混入精确名称。在页面内只读检查可选项。 |
| `program/ops.ts` | 输入和选择前检查遮挡。指针移动后核对节点、框架、位置与链接，阻止误点替换后的控件。等待延迟选项时只做读取，绑定节点后再执行一次选择。 |
| `packages/browser-core/test/browser-selector-diagnostics.test.ts` | 原件不变。用 `node:test` 和严格断言执行原测试。 |
| `scripts/build-browser-core.mjs` | 构建时从 `browser-script.ts` 只取第 39 至 51、76 和 1274 至 1317 行，用于超时与清理。禁用普通脚本执行。 |
| `src/browser-use/core.mjs` | Mori 的单页绑定和权限入口。标签路由参考上游 `packages/tui/src/runtime/browser/headless-chrome-provider.ts` 的 `executeProgramOp`。 |

需要恢复兼容工具时，在 MCP 进程中设置 `MORI_BROWSER_TOOLS=legacy` 并重连。回退接入改动时保留主线的 Browser Core 和选项匹配修复，重新构建即可。无需迁移会话。
