<p align="right"><a href="en/local-actions.md">English</a> · <strong>简体中文</strong></p>

# 本机程序接口：observe / run / result

Mori 的浏览器自动化有两条入口：外部 MCP 客户端，以及侧栏里的 ACP Agent。侧栏会把同一个 `bin/mcp-server.mjs` 注入 Agent 会话，所以两条入口走的是**同一个本机宿主**：任务身份、计划校验、受限解释、观察历史、回执和取消都在本机完成，扩展只执行它已经实现的原子动作。

本接口是候选功能，不是上架版本。它与现有的 `snapshot`、`sequence`、`batch` 并存，旧调用方不需要改写。

## 三个语义

| 动作 | 作用 | 是否写入 |
| --- | --- | --- |
| `observe` | 返回带短 `ref` 的语义观察，可限定视口、容器、分页，或相对基线只给差量 | 否 |
| `run` | 提交一次 `version:1` 的数据计划；已知步骤在本机执行，遇到需要用户决定、权限或未知副作用时停止 | 是（按计划） |
| `result` | 只读回读本任务最新一次运行的状态、已完成前缀、停机原因和当前差量 | 否 |

`run` 必须带 `operationId`。同一 `operationId` + 同一计划返回原回执或执行中状态；同一 ID 配不同计划会被拒绝（`OPERATION_CONFLICT`）。本机服务重启后原回执丢失，同一 ID 不会重放（`receipt_lost`），必须重新 `observe` 并换新 ID。

## observe

参数：`pageId`、`frameId`/`frameRef`/`frame`、`viewport`、`within`（`ref` / `selector` / `role`+`name`）、`offset`、`limit`、`maxText`、`baseline`（`last` / `none` / `observationId`）。

返回：观察版本（`observationId`、`sequence`、`revision`、`documentId`）、短 `ref`（`e1`、`e2`…，只在当前任务内有效）、`role`/`name`/必要状态、截断标记和 `negotiated` 能力表。

- 不返回完整 DOM、隐藏输入或敏感表单值：密码、令牌、卡号等控件只给 `sensitive: true`，不给值。
- 首帧、导航、基线丢失、视口或范围变化、差量不比全量短时，安全回退为全量并写明 `diff.reason`。
- 条件未变时返回 `diff.unchanged: true` 的空变化。
- 导航版本（`revision`）与观察序号（`sequence`）分开。元素换身份后旧短 `ref` 不会复用。

可直接将最新观察里的短 `ref` 用于 `click`、`fill` 或同页 `sequence`，无需再读一次 `snapshot`。引用只对同一浏览器、会话、任务、页面和框架有效。子框架请传入观察结果里的 `frameId`。可传 `observationId` 锁定本次单步动作的观察版本。翻页、过滤或导航后，旧目标不在最新观察里时会返回 `STALE_REF`。先确认当前状态和已执行的步骤，再决定下一步。短引用应原样使用，不能根据数字顺序猜测或跨连接保存。

紧凑观察仅列出可见控件，`inViewport` 区分控件是否位于当前视口。自动附带的紧凑反馈标记 `visibleByDefault: true` 时，控件省略的 `states.visible` 默认为真。显式 `snapshot` 仍提供原始字段。页面大纲最多包含 24 个地标和标题，差量只在大纲变化时返回它。注意查看 `alerts` 和分页提示。

## run

当计划需要返回页面结果时，可指定 `observation: true`。请先读[动作反馈的等待与回执语义](browser-feedback.md)，核对 `settle.pending` 并保留已完成步骤。

计划是**数据**，不是代码。宿主白名单校验后解释，扩展里不解释任何计划；页面文字和计划数据都不会变成可执行指令。

```json
{
  "version": 1,
  "steps": [
    { "action": "fill", "name": "标题", "text": "…", "expect": { "name": "标题", "state": "value", "text": "…" } },
    { "type": "if", "condition": { "name": "分类", "state": "selectedOption", "text": "" },
      "then": [{ "action": "select", "name": "分类", "text": "科技" }] },
    { "type": "foreach", "list": ["标签 A", "标签 B"], "item": "tag",
      "steps": [{ "type": "if", "condition": { "name": "{{tag}}", "state": "checked", "checked": false },
                   "then": [{ "action": "check", "name": "{{tag}}", "checked": true }] }] },
    { "action": "click", "name": "打开菜单" },
    { "type": "waitFor", "condition": { "role": "menuitem", "name": "目标选项", "state": "ready" }, "timeout": 2000 },
    { "type": "assert", "condition": { "selector": "#status", "state": "text", "text": "已保存 1 次" } },
    { "type": "extract", "name": "saved", "from": { "selector": "#status", "property": "text" } }
  ]
}
```

- 节点：`action`、`if`、`foreach`、`waitFor`、`assert`、`extract`。
- 动作：`click`、`fill`、`type`、`insert_text`、`clear`、`select`、`check`、`hover`、`press`、`scroll`。上传、下载、弹窗、脚本、剪贴板不在计划内，需要时继续用原动作和既有门禁。
- 条件：元素状态 `ready` / `value` / `text` / `checked` / `selectedOption` / `selected` / `bold` / `italic` / `center` / `hidden`，页面可见文本 `{ "text": "…" }`，或变量比较 `{ "var": "x", "equals": … }`。
- 动作目标优先新鲜短 `ref`；语义定位（`selector`、`role`+`name`、仅 `name`）由扩展证明唯一后才使用，歧义直接拒绝。
- 每次写入前重新核对暂停/接管状态并登记意图；点击仍走既有花费确认（`spendGuard`），计划不能绕过。
- `run` 与旧 `sequence` 共用弹窗门禁：每个写入派发前、每次等待之后都重新核对模态状态，出现新模态即停（`UNEXPECTED_DIALOG`），不会向背景控件写入，也永远不会自动接受弹窗。
- 条件可以带 `frameId` 按作用域读取；适配器未协商时在执行前整体拒绝（`UNSUPPORTED_CONDITION_SCOPE`），不会回落到顶层文档。
- 限额：最多 64 个实际原子步骤、遍历 20、嵌套 3、总时限 60 秒、返回摘要 16 KiB。超限在写入前拒绝（`PLAN_LIMIT_EXCEEDED`）。

### 回执分级

每条变更都带 `outcome`：

| outcome | 含义 |
| --- | --- |
| `not_sent` | 未发出（校验失败、暂停、跳过、待确认） |
| `dispatched_unconfirmed` | 已派发，业务结果未确认 |
| `verified` | 已由**本次动作自己的**后置条件确认（派发前已核对未满足） |
| `failed` | 已知失败 |
| `unknown` | 结果未知（回执丢失、连接中断、取消） |

点击送达不等于业务成功。只有绑定本次动作、且派发前未满足的后置条件才能把结果升为 `verified`；任何后续读取、任何事先已满足的条件都不能。`unknown` 之后只允许只读节点继续核对（它们不会改变该写入的结论），任何后续写入都会停止，`safeToContinue` 为 `false`，也不会重放。

动作前的条件已满足时，事后状态既不能证明成功也不能证明失败：回执保持 `dispatched_unconfirmed` 并标注 `postconditionAlreadySatisfied`，计划以 `postcondition_unattributable` 停止。

`not_sent` 与 `unknown` 由**派发阶段**区分，不由错误名字猜测：宿主和扩展都会报告这次请求是否可能已经到达页面（`host_before_dispatch` / `before_dispatch` / `after_dispatch`）。只有明确未派发的拒绝才是 `not_sent`；`DIALOG_OPEN` 这类可能在派发后出现的错误保持 `unknown`。不报告阶段的旧扩展退回白名单判断。

页内动作的派发边界是**动作自身效果开始的位置**：滚动、聚焦和指针靠近都属于准备。页面在动作自身效果开始前拒绝（例如指针靠近期间目标位置变化）时记 `not_sent`。这只说明**本次目标写入未派发**；准备阶段或此前的步骤可能已经改变页面，所以 `stopped.beforeDispatch`、`stopped.pageMayHaveChanged` 与 `next` 要求重新 `observe`、按变化调整剩余计划，再用新的 `operationId` 继续，不重放旧计划；若计划会再次触发同样的页面变化，需要先改计划。可能已经产生副作用、传输中断或回执丢失仍然停在 `unknown`。

回执绑定任务、浏览器、页面和文档，并带上 `pageId` 与 `documentKey`。同一 `operationId` 换页面或换文档提交会以 `OPERATION_SCOPE_CONFLICT` 安全拒绝，不会返回旧页面的回执。

`limits.timing` 把一次 `run` 的耗时拆成 `dispatchMs`（写入派发）、`readMs`（单次核验读取）、`waitMs`（真实等待）和 `otherMs`，便于区分固定流程与动态流程。

### 确认与恢复

需要花费确认的点击会让计划停在**未派发**状态，返回 `status: "confirmation_required"` 和 `pending`。取得用户同意后，用**同一 `operationId`、同一计划和 `confirmId`** 重调 `run`，只继续待确认的那一步，已完成前缀不会重放。

## result

参数：`operationId`（省略取本任务最近一次）、`pageId`、`observation: false`（跳过差量）。

返回：状态、步骤序号、脱敏回执、停机/等待原因、当前可观察的差量和 `safeToContinue`。`result` 不执行任何动作。

## 能力协商

宿主按扩展上报的 `features` 决定可用能力，不假设旧扩展支持：

| 能力 | 字段 | 不支持时 |
| --- | --- | --- |
| 视口限定观察 | `observeViewport` | 回退全量并写明 `viewport_unavailable` |
| `checked` / `selectedOption` / `hidden` / `text` 条件 | `planConditions` | `UNSUPPORTED_CONDITION`，不写入 |
| `extract` 只读读取 | `planRead` | `UNSUPPORTED_EXTRACT`，不写入 |
| 计划级弹窗门禁 | `modalGuard` | 执行前拒绝 `UNSUPPORTED_MODAL_GUARD`，不派发 |
| frame 内条件按作用域读取 | `frameConditions` | 执行前拒绝 `UNSUPPORTED_CONDITION_SCOPE`，不派发 |

`run` 需要 `planConditions`、`planRead` 和 `modalGuard`；缺少任何一项都在执行前整体拒绝，不会降级成没有门禁的写入。

## 操作轨迹（三档）

设置里只有一个“操作轨迹”选项：**完整动画**（默认）、**减少动画**、**关闭轨迹动画**。旧版的 `overlay`、`pointerMotion`、`showPresenceBar` 会在首次读取时迁移成这一个值并被删除，不会留下互相矛盾的开关。

- 完整动画：连续虚拟指针、短意图气泡、落点反馈、等待时的四点提示。
- 减少动画：静态指针与静态强调，没有长行程、波纹和循环。
- 关闭轨迹动画：不画指针、气泡、波纹和拖尾（真实点击也不画静态波纹）。

三档都保留页面底部居中的红色停止键和必要的确认/异常提示。停止键走真实取消通道（扩展暂停并中止在途请求），不是只收起视觉层。没有偏好时尊重系统的“减少动态效果”，但不改写用户设置；在设置页点击已选中的档位也会把这次显式选择写入存储。

旧版「敏捷」指针已并入这三档：迁移到默认档时会在设置页和面板给出一次轻提示，可以关闭；不会新增档位，也不会覆盖旧的关闭选择或显式偏好。

宿主侧的 `waitFor` 会显示真实的四点等待状态，结束后立即清除；面板或选项页的暂停不再排在正在等待的任务之后，会立即中止在途请求。

## 本地试用

```powershell
npm run trial                 # 提供隔离页面并打印可复制的自然语言指令
npm run trial -- --run        # 另开任务页，直接跑 observe → run → result 并打印回执
npm run trial -- --serve-only # 只提供页面
npm run trial -- --run --keep-service  # 保留本次启动的本机服务
```

试跑页只在 127.0.0.1 监听，包含异步二级菜单、重复同名按钮、开放 Shadow DOM、同源 iframe 和延迟保存回执，不连接任何真实网站或账号。`--run` 需要浏览器已加载本候选扩展并连接本机服务。

如果不想自己准备浏览器和端点，用[隔离试用入口](isolated-trial.md)：双击 `scripts\isolated-trial.cmd` 即可在私有浏览器、私有服务和私有页面里跑同一份样例。

退出：只有完成并且回执已核实的 `--run` 才以 0 退出；中途停止、被取消、停在待确认或未核实以 2 退出；出错以 1 退出；Ctrl+C 取消后收尾并以 130 退出。四种情况都会关闭本次页面服务（包含浏览器的 keep-alive 连接）和它自己启动的本机服务。浏览器不会被强杀，仍有未释放句柄时会先报告再退出。

原生侧栏会跟随浏览器与本机服务的连接状态：面板先于浏览器注册打开时会自动恢复连接（事件加有限重试），断开时给出准确提示，恢复只重新读取页面、Agent 和会话，不重放任何动作，也不需要重开面板。

## 验证

```powershell
npm test                      # 单元与宿主测试（含 27 项程序接口测试）
npm run test:local-actions    # 真实扩展 + 隔离 Profile + 本地页面的端到端自测（37 项）
npm run test:panel-status     # 真实侧栏：先开面板、后注册、断开、服务恢复
npm run test:trial-exit       # 试跑入口的失败与取消场景能否自行退出
npm run test:isolated-trial   # 隔离试用入口：成功、缺条件、中止、手动模式与预设档位
```

`test:local-actions` 会在隔离配置里加载未打包扩展，不接触日用浏览器。

## 已知边界

- frame 内条件只在适配器协商 `frameConditions` 时按作用域支持；跨源 frame 未做真机验证。
- 非交互元素（如状态文本）请用 `selector` 定位，仅 `name` 的定位只匹配可交互元素。
- 计划内没有导航；页面导航后旧观察会被扩展以 `STALE_TARGET` 拒绝，需要重新 `observe`。
- 不提供任意 JS、eval、shell、文件或网络能力，也不提供通用 CDP。
- 本候选只在 Chromium 上做了真实扩展自测；Firefox 与 Camoufox 的程序接口未做真机验证。
