<p align="right"><a href="en/chromium-transport.md">English</a> · <strong>简体中文</strong></p>

# Browser Core 的 Chromium 传输

可信本机模块用 `broker.openBrowserTransport(scope, signal)` 连接 Mori 已认领的任务页。连接沿用扩展身份、版本和本机令牌。扩展权限保持不变。MCP、普通 HTTP 动作和网页都没有这个入口。

## 连接与停止

`scope` 必须带齐 `browserId`、`sessionId`、`taskId`、`pageId`、`tabId` 和 `revision`。宿主检查会话归属、扩展版本和 WebSocket 来源。扩展只在收到匹配的 `ready` 后接受 `core` 消息，并在每条命令发出前核对任务、页签、版本和暂停状态。可信调用方负责用户授权、敏感信息处理、动作串行化和回执。请勿将调试指令作为模型参数。

每个连接使用独立的随机标识。命令和回复按请求标识配对。取消、超时和断线后忽略迟到的回复。写入可能已经发生，核对页面和回执后再决定下一步。接管、关闭和断开会释放对应连接。`resetConnection()` 会重新检查绑定并启用页面事件。`close()` 只释放传输，用户页签保持打开。页面版本变化后需要重新观察和绑定。

## 兼容范围

- [Chrome 调试接口](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted_domains)从 125 起支持扁平子会话。跨进程框架按 `tabId`、附属 `sessionId` 和父框架关系路由，拒绝脱离或未知的会话。同进程框架共享目标，由 Browser Core 处理执行上下文。
- 指令集按需开放页面、输入、可访问性和 DOM 查询等能力。原生 JavaScript 弹窗使用 Page 事件。拒绝 Browser 域、下载控制和文件上传。不转发请求正文、认证头或控制台日志。
- 此通道要求 Chromium 调试接口。Firefox 和 Camoufox 明确返回 `UNSUPPORTED_TRANSPORT`。[默认工具](mcp.md#默认工具)由可信宿主接入此通道。缺少传输时不会自动切换到兼容模式。

## 测试与来源

按[贡献流程](../CONTRIBUTING.md)安装后运行以下命令。浏览器专项默认使用 Edge。设置 `EMAO_BROWSER_CHROME` 可指定支持 `--load-extension` 的浏览器，例如 Chrome for Testing。设置 `EMAO_BROWSER_HEADED=1` 可显示窗口。专项使用临时配置，测试副本移除日用扩展密钥和原生通信权限，只连接本次本机服务。测试结束后清理临时目录。

```sh
npm run check
npm run test:chromium-transport
npm run test:chromium-transport-browser
```

[上游原件](../vendor/minimax-code/excerpts/CoreTransport.ts)取自 [MiniMax Code 83d6ef8](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/tui/src/runtime/browser/headless-chrome-provider.ts#L1605-L1692)。只摘取内部类 `CoreTransport`。构建时添加导出，转为 Node.js 模块，并随附 MIT 全文和声明。Mori 在 `lib/browser-use/chromium-transport.mjs` 和 `adapters/chromium/extension/browser-transport.js` 实现宿主与扩展适配。

更新时核对[清单](../vendor/minimax-code/transport.json)中的提交、文件对象、行号、摘要和许可，再重跑专项。回退时一起撤销本批宿主与扩展改动，重新构建，无需迁移会话。
