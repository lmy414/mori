#!/usr/bin/env node
// Isolated local trial entry: a private browser, a private service, a private
// state directory and a private page, all started and reclaimed by this run.
//
//   node scripts/isolated-trial.mjs                    headless: run the local sample, then exit
//   node scripts/isolated-trial.mjs --watch            visible: run the sample once, then stay open
//   node scripts/isolated-trial.mjs --watch --manual   visible: no automatic run, stay open
//   node scripts/isolated-trial.mjs --watch --headless same, without a window (for automated checks)
//   node scripts/isolated-trial.mjs --tier reduced     preset full / reduced / off in the private profile
//   node scripts/isolated-trial.mjs --chrome <path>    use this Chrome or Edge binary
//   node scripts/isolated-trial.mjs --dir <path>       use this run directory (kept afterwards)
//   node scripts/isolated-trial.mjs --keep             keep the temporary run directory
//
// What it never does: touch the daily browser or its profile, talk to the daily
// service, install or change the native messaging host, read credentials, open a
// real site or account, or print the service token. The page and the service
// listen on 127.0.0.1 only.
//
// Exit: the local trial's own code is passed through. 0 means the run completed
// and its receipt was verified, 2 means it stopped or was never verified, 1
// means an error and 130 means Ctrl+C. Every case closes only what this run
// started.

import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../lib/paths.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const value = name => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : undefined; };
const watch = flag('--watch');
const forceHeadless = flag('--headless');
const manual = flag('--manual');
const keep = flag('--keep');
const tier = value('--tier');
const dirArg = value('--dir');
const chromeArg = value('--chrome');
const TIERS = ['full', 'reduced', 'off'];
const TRIAL_CODES = { 0: '试跑完成并已核实', 1: '试跑出错', 2: '试跑中途停止或未核实', 130: '试跑被取消' };

const exists = target => fs.access(target).then(() => true, () => false);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// --- preflight: say what is missing, never install anything ------------------
const problems = [];
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 19)) problems.push(`需要 Node.js 22.19 或更高版本，当前是 ${process.versions.node}。`);
if (tier && !TIERS.includes(tier)) problems.push(`--tier 只能是 ${TIERS.join('、')}。`);
if (manual && !watch) problems.push('--manual 需要与 --watch 一起使用。');
if (chromeArg && !(await exists(chromeArg))) problems.push(`--chrome 指定的浏览器不存在：${chromeArg}`);

const built = path.join(ROOT, 'adapters', 'chromium', 'extension');
if (!(await exists(path.join(built, 'manifest.json')))) {
  problems.push('缺少本地构建产物 adapters/chromium/extension。请先运行 npm run build；本入口不会自动构建。');
}

let runDir = null;
let ownsRunDir = false;
if (dirArg) {
  runDir = path.resolve(dirArg);
  const entries = await fs.readdir(runDir).catch(() => null);
  if (entries && entries.length) problems.push(`--dir 指定的目录必须为空或不存在：${runDir}`);
} else {
  ownsRunDir = true;
}

if (problems.length) {
  console.error('无法启动隔离试跑：');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

let chromium, createBroker, requestAt, isolatedChromiumExtension;
try {
  ({ chromium } = await import('playwright-core'));
  ({ createBroker } = await import('../lib/broker.mjs'));
  ({ requestAt } = await import('../lib/client.mjs'));
  ({ isolatedChromiumExtension } = await import('../lib/isolated-extension.mjs'));
} catch (error) {
  console.error('无法启动隔离试跑：缺少本机依赖。请在项目根目录运行 npm ci；本入口不会自动安装任何东西。');
  console.error(`  ${error?.message ?? error}`);
  process.exit(1);
}

// Branded Chrome and Edge stopped loading unpacked extensions from the command
// line, so the plain Chromium build that already sits next to this dependency
// is tried first. An explicit --chrome is never silently replaced.
const browserCandidates = [];
if (chromeArg || process.env.EMAO_BROWSER_CHROME) {
  browserCandidates.push({ label: chromeArg ? '--chrome' : 'EMAO_BROWSER_CHROME', path: chromeArg ?? process.env.EMAO_BROWSER_CHROME });
} else {
  const managed = chromium.executablePath?.();
  if (managed && await exists(managed)) browserCandidates.push({ label: '本机 Chromium（playwright-core 自带）', path: managed });
  for (const [label, candidate] of [
    ['Chrome', process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe')],
    ['Chrome', process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe')],
    ['Chrome', process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')],
    ['Edge', process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
    ['Edge', process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
  ]) if (candidate && await exists(candidate)) browserCandidates.push({ label, path: candidate });
}
if (!browserCandidates.length) {
  console.error('无法启动隔离试跑：');
  console.error('  - 未找到可用的 Chromium 内核浏览器。请用 --chrome <路径> 或环境变量 EMAO_BROWSER_CHROME 指定。');
  process.exit(1);
}

// --- this run's own resources ------------------------------------------------
if (!runDir) runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mori-isolated-trial-'));
const stateDir = path.join(runDir, 'state');
let context = null;
let broker = null;
let pageServer = null;
let child = null;
let finished = false;

async function cleanup() {
  if (finished) return;
  finished = true;
  if (child && child.exitCode === null) { try { child.kill(); } catch { /* already gone */ } }
  try { await context?.close(); } catch (error) { console.warn(`关闭隔离浏览器失败：${error.message}`); }
  try { await broker?.close(); } catch (error) { console.warn(`关闭本次启动的本机服务失败：${error.message}`); }
  if (pageServer) {
    pageServer.closeAllConnections?.();
    await new Promise(resolve => pageServer.close(() => resolve()));
  }
  if (ownsRunDir && !keep) await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
}

// A hard exit can cut a pending write to a pipe, so the streams drain first.
async function exitWith(code) {
  process.exitCode = code;
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && (process.stdout.writableLength || process.stderr.writableLength)) await sleep(20);
  process.exit(code);
}

let aborting = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (aborting) return;
    aborting = true;
    void (async () => {
      await cleanup();
      console.log('已关闭本次启动的浏览器、本机服务和临时目录。');
      await exitWith(signal === 'SIGINT' ? 130 : 143);
    })();
  });
}
// Once an abort is under way the signal handler owns the exit code, so the
// normal path must not race it with the child's own code.
const handOverToAbort = async () => { if (aborting) await new Promise(() => {}); };

console.log('Mori 隔离试跑');
console.log(`临时目录：${runDir}${ownsRunDir && !keep ? '（结束时删除）' : '（保留）'}`);
console.log('浏览器配置、服务状态和页面都在这个目录里，与日用环境无关。');

try {
  await fs.mkdir(stateDir, { recursive: true });
  broker = await createBroker({ stateDir, warmSessions: false });
  const extension = await isolatedChromiumExtension(runDir, built);

  // Every candidate gets its own profile; a browser that refuses to load the
  // unpacked extension is closed and the next one is tried.
  let worker = null;
  for (const [index, candidate] of browserCandidates.entries()) {
    const attemptProfile = path.join(runDir, `profile${index ? `-${index}` : ''}`);
    try {
      context = await chromium.launchPersistentContext(attemptProfile, {
        executablePath: candidate.path,
        headless: !watch || forceHeadless,
        // This entry owns the abort: Playwright must not close the browser and
        // exit the process before the run has reclaimed its own resources.
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
          '--no-first-run', '--no-default-browser-check',
          `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
        ],
        env: { ...process.env, EMAO_BROWSER_STATE_DIR: stateDir },
        viewport: { width: 1280, height: 900 },
        reducedMotion: 'no-preference',
      });
      worker = context.serviceWorkers()[0]
        || await context.waitForEvent('serviceworker', { timeout: 20000 }).catch(() => null);
    } catch (error) {
      console.warn(`尝试 ${candidate.label} 失败：${error.message}`);
    }
    if (worker) { console.log(`隔离浏览器：${candidate.label}（${candidate.path}）`); break; }
    console.warn(`${candidate.label} 没有加载本候选扩展，改试下一个。`);
    try { await context?.close(); } catch { /* already gone */ }
    context = null;
  }
  if (!worker) {
    throw Error('没有可用的浏览器加载本候选扩展（未使用任何调试开关）。请用 --chrome 指定一个允许加载未打包扩展的 Chromium 内核浏览器。');
  }
  const extensionId = new URL(worker.url()).host;
  // The endpoint goes straight into the private profile; it is never printed.
  await worker.evaluate(endpoint => chrome.storage.local.set({ endpoint, emaoLanguage: 'zh-CN' }), { port: broker.port, token: broker.token });
  if (tier) await worker.evaluate(value => chrome.storage.local.set({ trajectory: value }), tier);

  const deadline = Date.now() + 30000;
  let browserId = null;
  while (Date.now() < deadline && !browserId) {
    const list = await requestAt(broker, { action: 'browsers' }).catch(() => ({ browsers: [] }));
    browserId = list.browsers?.[0]?.id ?? null;
    if (!browserId) await sleep(200);
  }
  if (!browserId) throw Error('隔离浏览器没有连上本次启动的本机服务。');
  console.log(`隔离浏览器已连接（${extensionId ? `扩展 ${extensionId}` : '扩展'}），本机服务端口 ${broker.port}（令牌不显示）。`);
  if (tier) {
    const status = await requestAt(broker, { action: 'status', browserId });
    console.log(`轨迹档位：${status.settings?.trajectory ?? '未知'}`);
  }

  if (watch) {
    const html = await fs.readFile(path.join(here, 'trial-page.html'));
    pageServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });
    await new Promise(resolve => pageServer.listen(0, '127.0.0.1', resolve));
    const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;
    const tab = await context.newPage();
    await tab.goto(pageUrl);
    await tab.bringToFront();
    console.log(`\n样例页面：${pageUrl}（已在隔离浏览器里打开）`);
  }

  let trialCode = 0;
  if (!manual) {
    console.log('\n运行本机样例（observe → run → result）…');
    trialCode = await new Promise(resolve => {
      child = spawn(process.execPath, [path.join(here, 'trial.mjs'), '--run', '--state-dir', stateDir], {
        cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: !watch,
      });
      child.stdout.on('data', chunk => process.stdout.write(chunk));
      child.stderr.on('data', chunk => process.stderr.write(chunk));
      child.on('error', error => { console.error(`无法启动本机试跑：${error.message}`); resolve(1); });
      child.on('exit', code => resolve(code ?? 1));
    });
    await handOverToAbort();
    console.log(`\n本机样例结束：${TRIAL_CODES[trialCode] ?? `退出码 ${trialCode}`}（退出码 ${trialCode}）。`);
  }

  if (!watch) {
    await cleanup();
    await exitWith(trialCode);
  }

  console.log(`
手动观看与操作（都在这个隔离浏览器里）：
  - 打开侧栏：点击工具栏里的扩展图标。
  - 三档轨迹：设置页 chrome-extension://${extensionId}/options.html → 「浏览器自动化」→「操作轨迹」，
    可选 完整动画 / 减少动画 / 关闭轨迹动画；侧栏里有同一设置。也可以用 --tier full|reduced|off 预设。
  - 停止：页面底部居中的红色停止键。它走真实的取消通道，会中止在途请求并暂停浏览器。
  - 恢复：侧栏或设置页里的「恢复网页操作」按钮。
  - 重新跑一遍样例：在侧栏里粘贴试跑入口打印的指令，或运行 npm run trial -- --serve-only 后自己打开页面。
退出：Ctrl+C 只关闭本次启动的浏览器、本机服务和临时目录，不会碰日用环境。`);
  await new Promise(() => {});
} catch (error) {
  await handOverToAbort();
  console.error(`隔离试跑失败：${error?.message ?? error}`);
  await cleanup();
  await exitWith(1);
}
