<p align="right"><a href="en/mcp.md">English</a> · <strong>简体中文</strong></p>

# Mori MCP 连接器

让 Claude Code、Codex、Cursor、OpenCode 或 VS Code 操作已登录的浏览器。Mori 通过标准输入输出（stdio）提供 MCP（Model Context Protocol）服务。客户端负责启动服务进程。浏览器和扩展需要保持运行，侧栏可以关闭。

只需要在侧栏聊天时，直接[接入 ACP Agent](usage.md#选择-agent)。想在侧栏和终端接续同一段对话时，请看 [ACP 代理](agent-sessions.md)。MCP 连接本身只提供浏览器工具。

默认使用 Browser Use。原有的 `emao_browser` 与[本机程序接口](local-actions.md)供兼容模式使用。

## 复制本机配置

1. [安装本机服务和扩展](installation.md)，在“设置 → 连接与诊断”中确认浏览器已连接。
2. 打开“设置 → 工具与审批 · MCP → MCP 连接器”。选择客户端格式，点击“复制配置”。
3. 把 `emao-browser` 条目合并到已有配置中，保留其他服务。若已有同名条目，更新它的启动命令和参数。
4. 在客户端重新连接 MCP 服务，确认工具列表只有 `observe` 和 `execute`。可以关闭 Mori 侧栏，继续在外部客户端操作。

| 客户端 | 常见项目配置文件 | 添加位置 |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `mcpServers` |
| Cursor | `.cursor/mcp.json` | `mcpServers` |
| Codex | 受信任项目或用户主目录下的 `.codex/config.toml` | `[mcp_servers.emao-browser]` |
| OpenCode | `opencode.json` | `mcp` |
| VS Code | `.vscode/mcp.json` | `servers` |

连接器读取本机 Node.js 和 `bin/mcp-server.mjs` 的绝对路径，并用 `--state-dir` 指向当前服务的状态目录。复制的配置只适用于这台电脑。换机器或移动目录后，请重新检测并复制。

## 手动配置

下面假设 Mori 位于 `C:/Tools/mori`，客户端能在 `PATH` 中找到 `node`，并且双方都使用默认状态目录。请按实际安装位置修改路径，只选适合客户端的一段。Windows 路径可以使用正斜杠。

### Claude Code 和 Cursor

```json
{
  "mcpServers": {
    "emao-browser": { "command": "node", "args": ["C:/Tools/mori/bin/mcp-server.mjs"] }
  }
}
```

### Codex

```toml
[mcp_servers.emao-browser]
command = "node"
args = ["C:/Tools/mori/bin/mcp-server.mjs"]
```

### OpenCode

```json
{
  "mcp": {
    "emao-browser": { "type": "local", "command": ["node", "C:/Tools/mori/bin/mcp-server.mjs"] }
  }
}
```

### VS Code

```json
{
  "servers": {
    "emao-browser": { "type": "stdio", "command": "node", "args": ["C:/Tools/mori/bin/mcp-server.mjs"] }
  }
}
```

## 默认工具

首次观察会在容量允许时附上 [Browser Programs 指南](browser-guidance.md)。客户端应把 `programGuide` 和 `observation` 一起交给模型。Pi 的 codemode 脚本应返回完整的 `structuredContent`。指南缺失、被截断或上下文丢失时，单独调用 `observe({guide:true})`。此调用不访问网页。直接以 `execute` 开始时，首次决策只能依赖工具说明和已有上下文。

侧栏要求 ACP 适配器转交会话的 MCP 配置。`pi-acp 0.0.36` 支持聊天，但不转交这些工具。Pi 自己配置的独立 MCP 有自己的任务归属。需要在同一会话接续操作时，请使用支持会话注入的适配器。分享预览只提供网页资料。

外部 MCP 和侧栏注入的 MCP 服务使用同一份工具说明。先用 `observe` 打开用户指定的 HTTP 或 HTTPS 网址，读取当前任务页的控件、引用、可见状态和下拉选项。多个浏览器在线且尚未绑定时，从返回的列表中选择 `browserId`，不要猜测身份。只有调用方指定任务时才传 `taskId`。

```json
{"url":"https://example.org/","mode":"outline"}
```

用 `execute` 传入唯一的 `operationId` 和一段异步 JavaScript 函数体。每个子目标写成一个程序。在程序内通过 `await page.observe()` 读取新控件，按实际标签定位。用有区别的完成条件排除旧结果，然后返回简短的 JSON 结论。程序可以分支、循环、选择、填写、滚动和等待。程序不能直接访问宿主文件、网络、页面 JavaScript 或调试协议。

```json
{"operationId":"read-title","code":"const page = await browser.page(); return await page.title();"}
```

查看 `writes` 和程序的 `value`。可见状态 `feedback.status` 和选项 `feedback.choices` 仅反映采样时的页面，不能单凭点击成功判定目标达成。采样被裁剪时 `statusTruncated` 或 `choicesTruncated` 为真，与观察树的 `truncated` 无关，样本里没有不等于页面上没有。接管、重新连接或页面跳转后先重新观察。中断时用原来的 `operationId` 调用 `observe` 核对回执，结果未知时禁止重放。

需要确认时先向用户说明目标与后果。用户同意后，在原会话和任务中只给 `execute` 传原来的 `operationId` 与 `confirmId`。Mori 会打开独立的扩展窗口。核对网站、目标和可能的花费后，选择“仅允许这一次”才会执行该步。关闭窗口视为拒绝。已完成的操作不会重复，后续代码不会自动继续。

## 兼容模式

Browser Use 需要提供 `browserUse: 1` 的 Chromium 扩展。Firefox 和 Camoufox 暂不提供所需传输，返回 `UNSUPPORTED_TRANSPORT`。现有客户端如需继续使用下列操作，在 MCP 进程环境中设置 `MORI_BROWSER_TOOLS=legacy` 并重连。删除该变量后重连即可恢复默认工具。

### 兼容模式下验证一次只读操作

在外部客户端发送下面的请求。

> 用 Mori 列出在线浏览器和容器。如果有多个，先让我选择。列出所选浏览器的标签页，读取我指定页面的标题和一级标题。不要点击或提交表单。

如果客户端允许直接调用工具，依次把以下参数传给 `emao_browser`。将 `browsers` 数组中目标项的 `id` 填入 `browserId`，将 `pages` 数组中目标项的 `id` 填入 `pageId`。

```json
{"action":"browsers"}
```

```json
{"action":"list_pages","browserId":"<browserId>"}
```

```json
{"action":"snapshot","browserId":"<browserId>","pageId":"<pageId>"}
```

多浏览器场景可用 `bind` 为当前会话设置默认 `browserId`，用 `unbind` 解除。Firefox 和 Camoufox 的不同容器各有一个 `browserId`。后续点击或输入前，先从最新快照读取 `ref` 和 `revision`。详见[动作总览](usage.md#动作总览)。

### 切换任务页

`open` 和 `new_page` 返回的 `pageId` 会成为当前任务的目标。切换前台标签页不会改变目标。要改用另一页，先调用 `list_pages`，再用目标的 `pageId` 调用 `snapshot`。后续同一任务可省略 `pageId`。如果任务页已失效，先明确选择新目标，避免重复提交上一次操作。

## 同页连续操作

Chromium 返回 `features.sequences: 1` 时，已知多个字段及后续动作可使用 `sequence`，一次工具调用执行同一页面的最多 20 个步骤。`pageId` 和 `revision` 取自当前观察。每个步骤填写精确 `ref`、`selector`、`role` 与 `name`，或唯一可操作控件的完整 `name`。

```json
{"action":"sequence","pageId":"page-id","revision":3,"operations":[{"action":"fill","ref":"title-ref","text":"标题"},{"action":"fill","ref":"body-ref","text":"正文"},{"action":"click","ref":"menu-ref"},{"action":"click","name":"指定选项"},{"action":"verify","ref":"title-ref","text":"标题"}]}
```

支持 `fill`、`click`、`select`、`check`、`press`、`wait`、`verify` 和末步 `snapshot`。精确命名点击会有界等待目标就绪并绑定真实引用。`press` 必须给出明确目标，`verify` 核对明确字段完整值。普通表单无需自行构造 Guard。成功回执包含已完成步骤及当前观察，可以据此继续。失败、目标失效、意外导航、弹窗或确认会停止后续步骤，核对已完成范围及可能派发的动作后再继续。旧适配器继续使用 `batch`。

侧栏自动分享的网页上下文包含已验证页面标识和可操作控件引用，不自动附带输入字段值。仍须按后续实际状态核对，页面变化后使用最新观察。

## 单步局部核验

当 `browsers` 返回的 Chromium `features.localConditions` 为 `1` 时，可以让浏览器核对单个动作的前后状态。每次调用仍使用明确的 `pageId` 和最新 `revision`。目标使用已观察到的 `ref`、唯一的 CSS 选择器或精确的 `role` 和 `name`。

例如，先选中正文编辑器内唯一的短句，再执行加粗。以下是两次独立的工具调用，`editor-ref` 和页面版本取自最新快照。

```json
{"action":"select_text","pageId":"<pageId>","revision":3,"ref":"editor-ref","text":"需要强调的短句"}
```

```json
{
  "action":"press","pageId":"<pageId>","revision":3,"ref":"editor-ref","key":"Control+B",
  "guard":{
    "before":{"ref":"editor-ref","state":"selected","text":"需要强调的短句"},
    "after":{"ref":"editor-ref","state":"bold","text":"需要强调的短句"},
    "skipIfSatisfied":true
  }
}
```

`select_text` 核对唯一文本范围和编辑器焦点。`guard.before` 核对选区，`guard.after` 读取实际计算样式。已经加粗时返回 `skipped:true`。`stateChangeVerified:true` 表示指定状态已满足。

打开异步菜单时，可在 `click` 的 `guard.after` 中指定 `{"selector":"#menu-item","state":"ready"}`，浏览器等待目标唯一、可见、可用。超时默认 1000 ms，上限 3000 ms。`check_state` 可用同样的 `condition` 对象单独读状态，支持 `ready`、`value`（完整字段值）、`selected`、`bold`、`italic` 和 `center`。

已知的短流程可在原有 `batch` 中使用这些条件。核验批次必须限定同一页面和版本，最多 20 步，总执行预算 30 s。每个编辑动作都需要明确的核验条件（`select_text` 自带选区核验）。遇到歧义、导航、暂停、确认或状态不匹配时停止后续操作。检查已完成回执和停止位置，再决定下一步。已派发的动作可能产生效果，禁止盲目重放。

局部核验目前支持 Chromium 主文档。其他适配器或旧扩展返回明确的能力错误，可继续使用普通单步操作。CLI 同样接收上述 JSON，例如 `mori call '<JSON>'`。需要测量时可单次添加 `diagnostics:true`，返回耗时，不包含额外页面正文。

## Edge 能绑定，但列页和打开页面都超时

`browsers` 和 `bind` 读取服务登记的浏览器信息。用 `list_pages` 验证扩展能否响应。若某一步卡住，可用同一任务的 `task_pause` 和 `paused: true` 暂停。新版 Chromium 扩展允许列页和任务暂停独立于页面脚本执行。

看到 `ADAPTER_UNRESPONSIVE` 时，先检查窗口、冻结的标签页和原生弹窗。仍无法列页时，在扩展中重新连接。恢复后显式指定 `pageId`，用 `snapshot` 或 `result` 核对结果。已发出的写入可能生效，不要自动重试。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 连接器无法读取路径 | 在当前仓库重新运行安装脚本（Windows： `.\scripts\install-native.ps1`；Linux： `node scripts/install-native.mjs`），重新加载扩展，点击“重新检测”。旧版本机服务可能不支持 `mcpConfig`。 |
| 服务启动失败 | 检查 Node.js 版本、脚本路径和依赖。在仓库根目录运行 `node bin/emao-browser.mjs browsers`，核对安装位置。 |
| 有工具，但 `browsers` 返回空列表 | 检查浏览器是否运行、扩展是否连接。核对启动参数中的 `--state-dir`，它优先于 `EMAO_BROWSER_STATE_DIR`。 |
| 能看到网页，却找不到聊天记录 | MCP 提供浏览器操作。需要共享对话时，使用相同 Agent、工作目录和 Mori 会话 ID 连接 ACP 代理。 |
| 想停止网页操作 | 右键单击扩展图标，选择“暂停网页操作”。取消分享只影响后续消息附带的网页内容。 |
