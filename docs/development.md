<p align="right"><a href="en/development.md">English</a> · <strong>简体中文</strong></p>

# Mori 开发、测试与发布

先按[贡献流程](https://github.com/lmy414/mori/blob/main/CONTRIBUTING.md)准备 Git 和 Node.js 22.19.0 或更新版本。命令在源码根目录运行。常规检查无需安装扩展或注册宿主。真实浏览器测试另见[安装指南](installation.md)。侧栏通过 ACP 连接本机 Agent，外部客户端通过独立 MCP 服务调用浏览器。两条路径共用[本机 Broker](protocol.md)。

## 仓库结构

```text
mori/
├── bin/
│   ├── emao-browser.mjs        # mori 命令行入口，含 agents、sessions、acp、mcp 和 restart
│   ├── mcp-server.mjs          # 标准 stdio MCP 服务端（@modelcontextprotocol/sdk + zod）
│   └── native-host.mjs         # 端点发现、Agent 管理、MCP 启动配置与剪贴板
├── lib/
│   ├── broker.mjs              # 本机 HTTP / WebSocket Broker、串行队列与路由
│   ├── acp-agent.mjs           # 通过 ACP SDK 连接本机 Agent
│   ├── acp-proxy.mjs           # 为本地客户端提供 stdio ACP 代理
│   ├── agent-channel.mjs       # 侧栏与代理共用的会话通道
│   ├── agent-sessions.mjs      # 会话索引、问答缓存、消息队列与审批
│   ├── agent-warmup.mjs        # 默认 Agent 预连接与重试
│   ├── agent-registry.mjs      # 本地发现、注册表查询与安装
│   ├── manage-agents.mjs       # 设置页本机管理请求和 mcpConfig
│   ├── batch.mjs               # 批量动作与停止条件
│   ├── bridge-version.mjs      # 扩展、宿主和 MCP 构建兼容判断
│   ├── conditions.mjs          # 动作条件与校验
│   ├── observe.mjs             # 页面观察、差异和短引用
│   ├── operations.mjs          # 操作回执与重复提交保护
│   ├── plan.mjs、program.mjs   # 本机计划校验与执行
│   ├── sequence.mjs            # 连续动作与结果验证
│   ├── clipboard.mjs           # 跨平台系统剪贴板读写（Windows PowerShell、Linux xclip/xsel/wl-clipboard）
│   ├── client.mjs              # Broker 发现、自动拉起与 HTTP 调用封装
│   ├── connection.mjs          # /ws/client 订阅客户端与重连管理
│   ├── files.mjs               # 本地文件校验、MIME 识别与防覆盖写入
│   ├── paths.mjs               # 状态目录与环境变量解析
│   └── spend-guard.mjs         # 花费操作检测与 60 秒单次 confirmId 管理
├── adapters/
│   ├── shared/                 # 侧栏、设置、元素选择、工作区、任务页与操作覆层
│   ├── chromium/extension/     # Chromium MV3 扩展源码与构建产物
│   ├── gecko/extension/        # Firefox 与 Camoufox 共享的 Gecko MV2 核心源码
│   └── camoufox/               # Camoufox Python 伴生服务（容器指纹、Marionette 原生输入）
├── scripts/
│   ├── build.mjs               # esbuild 打包共享模块并生成 firefox / camoufox 扩展目录
│   ├── install-native.ps1      # Windows Native Messaging 注册与本机运行时记录
│   ├── install-native.mjs      # Linux 用户级 Native Messaging 注册与本机运行时记录
│   ├── sign-firefox.mjs        # AMO 源码归档、审核说明与签名提交
│   └── package.mjs             # web-ext 校验与打包、npm pack 和 SHA-256 清单生成
├── tests/                      # 单元测试、启动测试与三端真实浏览器回归测试
└── docs/                       # 项目文档
```

`adapters/firefox/extension/` 和 `adapters/camoufox/extension/` 是 `npm run build` 的构建输出目录，已在 `.gitignore` 中忽略。修改 Gecko 扩展逻辑时请编辑 `adapters/gecko/extension/`，修改跨内核共享逻辑时请编辑 `adapters/shared/`。

## 构建与校验

扩展使用 [Tone UI](https://github.com/realchendahuang/tonenote) 1.2.0 的官方 Web 发行文件。`adapters/shared/tone-ui.js` 导入 Vanilla 和 Headless SDK。`mori.css` 将扩展的主题变量映射到 Tone。上游文件和 MIT 许可证在 `adapters/shared/tone/`，来源见[第三方组件说明](../THIRD_PARTY_NOTICES.md)。

构建时，脚本会核对 `sha256.json`，打包本地脚本，并为网页选择器和覆层提取颜色、阴影和动效参数。升级 Tone 时，请核对发行文件的版本、许可证和差异，再更新摘要。扩展运行时从本地加载这些资源。

```powershell
npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org --replace-registry-host=always
npm run check      # 构建、扩展校验、单元测试和启动回归
```

安装时保留锁文件的版本和完整性摘要。分步排查可先运行 `npm run build`，再运行 `npm run lint:ext`。构建会重写 Chromium 目录里的已跟踪产物，提交前核对差异。

修改 `sidebar-picker.js` 或 `picker.js` 后请重新构建并加载扩展。`sidebar-workspace.js` 负责保存和恢复网页，`workspace-tabs.js` 管理分组和休眠，`task-tabs.js` 管理临时页回收。更改本机服务后，等任务结束再运行 `node bin/emao-browser.mjs restart`，然后重新连接客户端。

`lint:ext` 要求两个 Gecko 目标均为 0 个错误。当前检查还会提示 `tabGroups` 的最低版本，并报告 `data_collection_permissions` 兼容性和动态 `innerHTML` 赋值警告。排查时请核对警告对应的源文件和调用位置。

## 测试套件

按影响选择以下命令。真实浏览器和外部程序按需单独准备。

```powershell
npm test               # ACP 代理与会话、注册表、MCP、批量动作、任务页和工作区
npm run test:startup   # MCP 零预热启动、Broker 重启恢复与订阅释放测试
npm run test:opencode  # 需要 PATH 中的 OpenCode，使用本地模拟模型测试 ACP 会话
npm run test:chromium  # Chrome 或 Edge 的侧栏、引用、设置页、工作区和网页操作
npm run test:local-actions # 真实扩展上的 observe / run / result 与三档操作轨迹
npm run trial         # 本地试跑入口：隔离页面与可复制的自然语言指令
npm run trial:isolated      # 隔离试用入口：私有浏览器、私有服务、私有页面，跑一遍本机样例
npm run test:isolated-trial # 隔离试用入口的无头自测
npm run test:firefox   # 真实 Firefox 多容器、分组、覆层与剪贴板回归
npm run test:camoufox  # 真实 Camoufox 多身份指纹、Draft.js / React 富文本与持久化回归
```

用临时状态目录、独立浏览器配置和本地测试页。Camoufox 测试默认可能写入系统剪贴板。设置 `EMAO_BROWSER_TEST_NO_SYSTEM_CLIPBOARD=1` 并记录跳过项。普通 `trial` 会连接现有浏览器。开发时优先用[隔离试用](isolated-trial.md)。

测试可选环境变量：

- `EMAO_BROWSER_CHROME`：指定 Chromium 回归使用的 Chrome 或 Edge 路径（未设置时自动探测常见系统安装目录）。
- `EMAO_BROWSER_FIREFOX`：指定 Firefox 回归使用的 `firefox.exe` 路径（未设置时依次读取 `.state/runtime.json` 和常见系统安装目录）。
- `EMAO_BROWSER_HEADED=1`：以可见窗口运行 `test:firefox`，方便现场观察动画和分组。
- `EMAO_BROWSER_PYTHON`：指定 `test:camoufox` 使用的 Python 虚拟环境路径（未设置时读取 `.state/runtime.json`）。

## 按影响选择测试

每次交付先跑 `npm run check`。按下表叠加专项。记录基线和候选提交、环境、命令、通过与失败数、跳过原因。缺少设备时列出待测项和所需条件。

| 改动 | 补充验证 |
| --- | --- |
| 文档、表单和工作流 | `node --test tests/project.test.mjs tests/pr-policy.test.mjs`。改工作流再跑 `actionlint .github/workflows/checks.yml`，核对真实 PR 的两个检查。 |
| 宿主、MCP 或侧栏会话 | `node tests/first-action.mjs` 和 `node tests/entry-reconnect.mjs`。核对首次写入、失效引用和断线回执。重连后不重放写入。涉及宿主注册时在独立 Windows 环境手测发现与重连。 |
| 任务页、交互或暂停 | `node tests/task-page.mjs`、`node tests/covered-target.mjs`、`node tests/native-dialog.mjs` 和 `node tests/edge-stall.mjs`。按影响验证切页、框架、遮挡、弹窗、暂停拒写和显式恢复。 |
| 扩展、轨迹或截图 | `npm run test:chromium`、`npm run test:local-actions` 和 `npm run test:screenshot`。逐档检查完整、减少和关闭动画，停止键始终可用。核对长页和元素像素、裁剪、覆层隐藏和文件防覆盖。可见效果另做人工检查。 |
| Gecko 或共享代码 | 在受影响内核跑 `npm run test:firefox` 和 `npm run test:camoufox`。核对容器、身份、焦点和剪贴板隔离。新增权限须说明用途、替代方案和拒绝授权时的行为。 |
| 兼容性与升级 | 单独构建 v0.5.0，设置 `MORI_PREVIOUS_ROOT` 为其绝对路径，指定 `EMAO_BROWSER_CHROME`，运行 `node tests/upgrade.mjs`。检查新装、混装提示、设置保留、首次动作和回退。 |

`tests/browser-entries.mjs` 在真实 Edge 中分开走外部 stdio MCP 和原生侧栏。侧栏使用脚本模拟 ACP，必要时用 `MORI_EDGE_EXECUTABLE` 指定 Edge。脚本结果不能证明真实模型表现。经授权做模型或性能对比时，固定模型、任务、超时、预算和动画档位。分入口报告正确率、首动作耗时、总耗时、调用数和样本量，保留失败与慢样本。

## 打包发布产物

仅维护者在明确授权后签名或发布。发布前同步包、锁文件和两份源清单版本。检查扩展 ID、协议兼容、权限差异、第三方声明和双语升级说明。用干净目录跑常规检查和相关平台回归。保留上一套匹配的宿主和扩展，记录恢复步骤。

```powershell
npm run package
```

`scripts/package.mjs` 会依次执行构建、`web-ext lint`、打包扩展与 `npm pack`，并在 `dist/` 生成：

- `mori-chromium-<版本>.zip`
- `mori-firefox-<版本>.xpi`（未签名）
- `mori-camoufox-<版本>.xpi`（未签名）
- `mori-host-<版本>.tgz`
- `sha256.json`（全部产物的字节数和 SHA-256 摘要）

打包脚本检查三个扩展清单是否齐全，并拒绝含 `.state/`、`.profiles/`、`native-runtime.json` 或 `node_modules/` 的 npm 包。本机服务包内含中英文 README 和 `docs/`。发布前用 `tar -tf dist/mori-host-<版本>.tgz` 核对文件列表，替换实际版本号。另核对最终签名文件的摘要和安装结果。若发布后出现回归，先暂停分发。待任务结束后成套恢复兼容的宿主与扩展，重连 MCP，核对设置和首次动作。代码用新的回退 PR 修复，保留旧标签。

### 为正式版 Firefox 签名

若要在正式版 Firefox 中持久安装扩展，需通过 Mozilla AMO（Add-ons Mozilla）完成自托管签名：

1. 在 [AMO API 凭据页面](https://addons.mozilla.org/developers/addon/api/key/) 创建 JWT issuer 和 secret，并首次接受 AMO 分发协议。
2. 将凭据写入当前终端环境变量 `WEB_EXT_API_KEY` 和 `WEB_EXT_API_SECRET`。
3. 发布新版本前同步更新 `package.json`、锁文件和 Chromium、Gecko 源清单的版本。先运行 `amo:prepare` 核对本地文件。准备提交审核时再运行 `sign:firefox`。

```powershell
npm run amo:prepare   # 生成未签名 XPI 与 AMO 可复现源码归档
npm run sign:firefox  # 默认提交到 unlisted 通道并自动上传源码归档
```

如需提交到公开商店，使用 `npm run sign:firefox -- --channel=listed`。也可以将 `apiKey` 和 `apiSecret` 写入本地忽略目录 `.state/amo.json`。

`amo:prepare` 将构建说明 `AMO_BUILD.md` 写入 `dist/mori-firefox-source-<版本>.zip`。`sign:firefox` 默认上传这份源码。审核通过后，`web-ext` 会将签名后的 XPI 下载到 `dist/signed/`。Firefox 与 Camoufox 共用扩展 ID `browser@emaostudio.dev`，同一版本号不能重复提交。

## 常见问题排查

**（1）“连接与诊断”一直显示“未连接”**

- 确认已运行安装脚本（Windows： `.\scripts\install-native.ps1`；Linux： `node scripts/install-native.mjs`），且目标浏览器（Chrome / Edge / Firefox）已重新加载扩展。
- 检查浏览器与终端是否使用了相同的 `EMAO_BROWSER_STATE_DIR`。
- 在终端运行 `node bin/emao-browser.mjs serve` 查看 Broker 是否存在端口或权限报错。

**（2）Firefox 拒绝安装未签名 XPI**

- 正式版 Firefox 默认禁止未签名扩展。开发测试请使用 Firefox Developer Edition 或 Nightly，并在 `about:config` 将 `xpinstall.signatures.required` 设为 `false`，或按上文流程完成 AMO 签名。

**（3）Camoufox 启动提示未配置 Python 路径**

- Windows：运行 `.\scripts\install-native.ps1 -Python "<path-to-venv>/Scripts/python.exe"`；Linux：运行 `node scripts/install-native.mjs --python "<path-to-venv>/bin/python"`。也可以设置环境变量 `EMAO_BROWSER_PYTHON`。

**（4）操作返回 `STALE_REF` 或 `STALE_TARGET`**

- 页面发生导航、局部重渲染或元素含义变化时，旧引用会被主动拒绝。重新调用 `snapshot` 或 `find` 获取最新 `ref` 和 `revision` 后重试即可。
