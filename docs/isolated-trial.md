<p align="right"><a href="en/isolated-trial.md">English</a> · <strong>简体中文</strong></p>

# 隔离试用入口

双击 `scripts\isolated-trial.cmd`（或在项目根目录执行 `node scripts/isolated-trial.mjs`），就在本机隔离环境里跑一遍样例：私有浏览器、私有服务、私有页面和私有状态目录，全部由这次运行启动，也全部由这次运行回收。

它默认只跑本机样例（`observe → run → result`），不访问任何真实网站或账号。

## 启动

| 方式 | 作用 |
| --- | --- |
| 双击 `scripts\isolated-trial.cmd` | 无头跑一遍本机样例，打印回执后退出 |
| 双击 `scripts\isolated-trial-watch.cmd` | 打开可见的隔离浏览器，跑一遍样例后保持打开，方便手动观看 |
| `node scripts/isolated-trial.mjs` | 与第一个启动文件相同 |
| `node scripts/isolated-trial.mjs --watch` | 与第二个启动文件相同 |
| `node scripts/isolated-trial.mjs --watch --manual` | 可见浏览器，不自动跑样例，只打开页面并打印手动办法 |
| `npm run trial:isolated` | 与第一条命令相同 |

可选参数：`--tier full|reduced|off`（在私有配置里预设轨迹档位）、`--chrome <路径>`（指定浏览器）、`--dir <路径>`（指定运行目录，结束后保留）、`--keep`（保留临时目录）、`--headless`（`--watch` 时也不开窗口，仅供自动化检查）。

## 前置条件

缺任何一项都会明确报错，本入口不会安装或构建任何东西：

- Node.js 22.19 或更高版本。
- 已在项目根目录执行过 `npm ci`（需要 `playwright-core` 和 `ws`）。
- 已有本地构建产物 `adapters/chromium/extension`；没有就先执行 `npm run build`。
- 一个允许加载未打包扩展的 Chromium 内核浏览器。默认先试 `playwright-core` 自带的 Chromium，再试系统里的 Chrome 和 Edge；也可以用 `--chrome` 或 `EMAO_BROWSER_CHROME` 指定。

## 隔离保证

- 浏览器使用临时目录里的独立配置，扩展是私有副本：去掉 `key` 和 `nativeMessaging`，因此不会联系原生宿主。
- 本机服务在进程内启动，状态目录在临时目录里，只监听 `127.0.0.1`；不读取、不改写日用状态目录。
- 页面是仓库里的 `scripts/trial-page.html`，只监听 `127.0.0.1`。
- 端点令牌只写进私有配置，从不打印；日志里没有密钥。
- 不使用任何调试开关：不加 `--enable-unsafe-extension-debugging`、`--no-sandbox`、`--disable-web-security` 之类的参数。
- 不要求处理凭据，不登录，不触碰日用浏览器、鼠标或全局配置。

## 手动观看三档、停止和恢复

用 `scripts\isolated-trial-watch.cmd`（或 `--watch` / `--watch --manual`）打开可见的隔离浏览器，然后：

- **三档轨迹**：打开设置页 `chrome-extension://<扩展 id>/options.html` →「浏览器自动化」→「操作轨迹」，可选 完整动画 / 减少动画 / 关闭轨迹动画；侧栏里有同一设置。入口会打印扩展 id。
- **停止**：页面底部居中的红色停止键。它走真实的取消通道，会中止在途请求并暂停浏览器；三档都保留它。
- **恢复**：侧栏或设置页里的「恢复网页操作」按钮。
- **打开侧栏**：点击工具栏里的扩展图标。

## 退出码

| 退出码 | 含义 |
| --- | --- |
| 0 | 样例完成，并且回执已核实 |
| 2 | 样例中途停止、被取消、停在待确认，或未核实 |
| 1 | 出错（含前置条件缺失） |
| 130 | Ctrl+C 取消 |

每种情况都只关闭这次运行启动的浏览器、服务、页面和临时目录；不会杀别的进程，也不会关掉不是它启动的服务。

## 限制

- 只支持 Chromium 内核浏览器；Firefox 与 Camoufox 没有这个入口。
- 可见窗口模式没有在桌面上自动验证过；本次验证全部在无头模式下完成。
- 跨源 iframe、原生 `confirm()` / `alert()` 未在真实页面验证。
- 样例页面与 `scripts/trial.mjs` 是同一份页面；试跑入口本身仍是 `npm run trial`（需要你自己连接浏览器）。

自测：`npm run test:isolated-trial`（无头，覆盖成功、缺条件、中止、手动模式、预设档位和日用状态目录不被触碰）。
