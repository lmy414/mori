<p align="right"><a href="en/browser-core.md">English</a> · <strong>简体中文</strong></p>

# 验证 Browser Core

本机模块 `lib/browser-use/core.js` 把页面操作交给 MiniMax Code 的 `BrowserCoreSession.executeOp`。本批只验证受控页面。产品侧栏、会话记录和模型工具仍使用现有入口。

## 运行测试

按[贡献流程](../CONTRIBUTING.md)安装依赖。第一项运行上游选择器测试和本机权限检查。第二项启动独立 Edge，使用浏览器调试协议（CDP）访问拦截到本机的合成页面。Playwright 负责启动、传输和独立断言。页面操作由 Browser Core 发出。

```sh
npm run test:browser-core
npm run test:browser-core-edge
npm run check
```

设置 `EMAO_BROWSER_CHROME` 可指定 Chrome 或 Edge 可执行文件。设置 `EMAO_BROWSER_HEADED=1` 可观察窗口。测试覆盖语义观察、元素引用、动态菜单、表单、勾选、分页、更新后读值、模态遮挡、同名节点替换和滚动。测试传输只连接一个主框架，不能据此认定真实扩展或 Gecko 已兼容。

## 接入约定

可信宿主用 `bindBrowserPage({ tabId, transport, authorize, beforePointerAction, readLiveFormState })` 绑定一个任务页。每次调用 `runOp(op, signal)` 都要校验操作和页签。只有宿主的 `authorize` 明确返回 `true` 才可继续。宿主必须在传输时再次核对来源、页面身份、框架、接管和敏感操作。连接失效时调用 `dispose()`。宿主负责关闭传输，不关闭用户页面。

`tabs` 仅报告已绑定的页签。其他页面操作须携带一致的 `tabId`。拒绝任意求值、坐标点击、无定位器的键盘输入、文件和未开放的操作。URL 只接受不含凭据的 HTTP(S) 地址。当前模块仅供可信宿主调用。接入模型前仍需上层审核、敏感信息过滤、事件和回执适配。

## 来源和差异

[清单](../vendor/minimax-code/core.json)记录[固定提交](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/browser-core)的原始摘要和本地摘要。路径相对于 `vendor/minimax-code/`。构建校验所有文件，并把上游四份许可与声明放进本机模块。上游第一方文件保留 MIT。升级时先核对许可和依赖，按清单取回原件，再复查下列差异并重新运行测试。

| 文件 | 用途和改动 |
| --- | --- |
| `packages/browser-core/src/` | 取自 0.2.1 的 61 个源码文件。保留传输契约、语义快照、引用、动作检查、弹窗、写入记录和程序操作。排除普通脚本入口的 `browser-script-worker.ts`。 |
| `browser-core.ts`、`program/ops.ts`、`program/page-script.ts` | 从实际目标取出审批信息，指针移动后重新核对。观察补充有界的可见状态和选项，不生成新的操作类型。 |
| `browser-form-state.ts` | 同步屏蔽支付、隐藏、文件和认证字段的值。 |
| `lib/browser-use/host.mjs`、`lib/browser-use/mcp.mjs` | Mori 接入层。模型说明参考[上游 Browser Programs](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/local-runtime-v2/assets/agents/mavis/skills/control-in-app-browser/references/browser-programs.md) 和 `local-browser-program.ts`，仅列受支持的调用。 |
| `browser-query.ts` | 通过 `nextOffset` 分页，只返回请求范围，避免把其他行写入临时文件。 |
| `program/page-script.ts` | 计算原生标签名称时排除标签关联的控件，避免选项文字混入精确名称。 |
| `program/ops.ts` | 输入和选择前检查遮挡。指针移动后核对节点、框架、位置与链接，阻止误点替换后的控件。 |
| `packages/browser-core/test/browser-selector-diagnostics.test.ts` | 原件不变。用 `node:test` 和严格断言执行原测试。 |
| `scripts/build-browser-core.mjs` | 构建时从 `browser-script.ts` 只取第 39 至 51、76 和 1274 至 1317 行，用于超时与清理。禁用普通脚本执行。 |
| `src/browser-use/core.mjs` | Mori 的单页绑定和权限入口。标签路由参考上游 `packages/tui/src/runtime/browser/headless-chrome-provider.ts` 的 `executeProgramOp`。 |

回退时撤销本批模块、构建和测试，重新构建即可。无需改动用户数据。
