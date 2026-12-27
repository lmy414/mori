#!/usr/bin/env node
// Local trial entry for the Mori program host.
//
//   node scripts/trial.mjs              serve the isolated page and print the
//                                       copy-paste instruction for the sidebar
//   node scripts/trial.mjs --run        additionally drive observe -> run ->
//                                       result against the connected browser
//   node scripts/trial.mjs --serve-only keep the page open without a browser
//   node scripts/trial.mjs --run --keep-service
//                                       keep a local service this run started
//
// Exit: a finished --run closes its page server and any service it started and
// then exits by itself. Only a run that completed and whose receipt was
// verified exits 0; a run that stopped, was cancelled, is still waiting for a
// confirmation or was never verified exits 2. A failure cleans up the same way
// and exits 1, and Ctrl+C cancels, cleans up and exits 130. The browser is never
// killed.
//
// The page is served on 127.0.0.1 only. Nothing here touches a real site,
// account or the extension configuration.

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBroker, healthy, requestAt } from '../lib/client.mjs';
import { applyStateDirectoryOption, stateDirectory } from '../lib/paths.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
applyStateDirectoryOption(argv);
const run = argv.includes('--run');
const serveOnly = argv.includes('--serve-only');
const keepService = argv.includes('--keep-service');
const browserArg = argv.includes('--browser') ? argv[argv.indexOf('--browser') + 1] : undefined;
const sessionId = `trial-${Date.now().toString(36)}`;
const taskId = 'mori-trial';

const page = await fs.readFile(path.join(here, 'trial-page.html'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(page);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

// --- lifecycle ---------------------------------------------------------------
let ownedService = null;
let finished = false;

async function closePageServer() {
  // A browser keep-alive connection would otherwise hold the server open.
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(() => resolve()));
}

async function closeOwnedService() {
  if (!ownedService) return;
  const service = ownedService;
  ownedService = null;
  if (keepService) { console.log('按 --keep-service 保留本次启动的本机服务。'); return; }
  try {
    await fetch(`http://127.0.0.1:${service.port}/shutdown`, { method: 'POST', headers: { Authorization: `Bearer ${service.token}` } });
    console.log('已关闭本次启动的本机服务。');
  } catch (error) { console.warn(`关闭本次启动的本机服务失败：${error.message}`); }
}

// Standard streams, signal handlers and one pending immediate never keep this
// process alive; anything else that still holds the loop is reported.
const BENIGN_HANDLES = new Set(['TTYWrap', 'SignalWrap', 'PipeWrap', 'Immediate']);
const lingeringHandles = () => (process.getActiveResourcesInfo?.() ?? []).filter(name => !BENIGN_HANDLES.has(name));

async function finish(code) {
  if (finished) return;
  finished = true;
  try { await closePageServer(); } catch (error) { console.warn(`关闭页面服务失败：${error.message}`); }
  await closeOwnedService();
  process.exitCode = code;
  // Let the event loop drain on its own first; only a real leftover is reported
  // and then ended, so a leak is never hidden behind a silent hard exit.
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && lingeringHandles().length) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const lingering = lingeringHandles();
  if (lingering.length) {
    console.warn(`仍有未释放的句柄：${lingering.join('、')}`);
    process.exit(code);
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { void finish(signal === 'SIGINT' ? 130 : 143); });
}

const instruction = `请在当前浏览器打开 ${url} ，先 observe 这个页面，然后用一次 run 完成：标题填「Mori 本地试跑」；分类选「科技」；勾选标签 A 和标签 B；点「打开菜单」并等待「目标选项」出现后点击；点击主保存按钮（两个同名按钮里 id 为 save-primary 的那个）；等待保存状态变为「已保存 1 次（save-primary）」；最后用 result 回读并告诉我保存次数。全程不要重放已完成的步骤。`;

console.log('Mori 本地试跑入口');
console.log(`页面：${url}`);
console.log('启动：node scripts/trial.mjs --run（需先加载本候选扩展并连接本机服务）');
console.log('退出：完成并核实为 0；中途停止或未核实为 2；出错为 1；Ctrl+C 为 130。四种情况都会关闭本次页面服务，本次启动的本机服务一并关闭，--keep-service 可保留。');
console.log('（页面只监听 127.0.0.1）\n');
if (serveOnly) {
  console.log('仅提供页面。在侧栏或 MCP 客户端粘贴下面这段指令即可试跑：\n');
  console.log(instruction);
  await new Promise(() => {});
} else if (!run) {
  console.log('在侧栏（或任意 MCP 客户端）粘贴下面这段指令即可试跑：\n');
  console.log(instruction);
  console.log('\n想直接看本机宿主的回执，运行：node scripts/trial.mjs --run');
  await new Promise(() => {});
} else {
  try {
  const stateDir = stateDirectory();
  const alreadyRunning = await healthy(stateDir);
  const endpoint = await ensureBroker(stateDir);
  if (!alreadyRunning) ownedService = endpoint;
  const { browsers } = await requestAt(endpoint, { action: 'browsers' });
  if (!browsers.length) throw Error('没有浏览器连接。请先在浏览器中加载本候选扩展并连接本机服务。');
  const browser = browserArg ? browsers.find(item => item.id === browserArg) : browsers.length === 1 ? browsers[0] : null;
  if (!browser) throw Error(`有多个浏览器，请用 --browser <id> 指定：${browsers.map(item => item.id).join(', ')}`);
  const scope = { browserId: browser.id, sessionId, taskId };
  const opened = await requestAt(endpoint, { ...scope, action: 'open', url, newTab: true });
  const pageId = opened.pageId;
  console.log(`已打开任务页 ${pageId}（浏览器 ${browser.name || browser.id}）`);

  const observation = await requestAt(endpoint, { ...scope, pageId, action: 'observe' });
  console.log(`observe：${observation.diff.mode}，${observation.controls.length} 个控件，短 ref ${observation.controls.slice(0, 6).map(c => `${c.ref}=${c.name || c.role}`).join(' ')}`);

  const plan = {
    version: 1,
    steps: [
      { action: 'fill', name: '标题', text: 'Mori 本地试跑', expect: { name: '标题', state: 'value', text: 'Mori 本地试跑' } },
      { type: 'if', condition: { name: '分类', state: 'selectedOption', text: '' }, then: [{ action: 'select', name: '分类', text: '科技' }] },
      { type: 'foreach', list: ['标签 A', '标签 B'], item: 'tag', steps: [
        { type: 'if', condition: { name: '{{tag}}', state: 'checked', checked: false }, then: [{ action: 'check', name: '{{tag}}', checked: true }] },
      ] },
      { action: 'click', name: '打开菜单' },
      { type: 'waitFor', condition: { role: 'menuitem', name: '目标选项', state: 'ready' }, timeout: 2000 },
      { action: 'click', role: 'menuitem', name: '目标选项' },
      { action: 'click', selector: '#save-primary' },
      { type: 'waitFor', condition: { selector: '#status', state: 'text', text: '已保存 1 次（save-primary）' }, timeout: 3000 },
      { type: 'extract', name: 'saved', from: { selector: '#status', property: 'text' } },
    ],
  };
  const result = await requestAt(endpoint, { ...scope, pageId, action: 'run', operationId: `${sessionId}-run`, plan });
  console.log(`run：${result.status}${result.stopped ? `（${result.stopped.reason}：${result.stopped.error ?? ''}）` : ''}`);
  for (const receipt of result.completed) {
    console.log(`  #${receipt.index} ${receipt.kind === 'write' ? receipt.action : receipt.type} -> ${receipt.outcome}${receipt.error ? ` (${receipt.error})` : ''}`);
  }
  console.log(`summary：${JSON.stringify(result.summary)}`);
  const status = await requestAt(endpoint, { ...scope, pageId, action: 'result' });
  console.log(`result：${status.status}，safeToContinue=${status.safeToContinue}，差量 ${status.observation?.diff?.mode ?? '无'}`);
  // Only a completed run whose stored receipt says the same may look successful.
  const verified = result.status === 'completed' && status.status === 'completed' && status.safeToContinue === true;
  if (!verified) {
    console.error(`本次试跑未完成或未核实（run：${result.status}，result：${status.status}）；以退出码 2 结束，请查看上面的回执。`);
    await finish(2);
  } else {
    console.log('\n同一 operationId 再次提交不会重复保存；可用 result 反复回读。');
    await finish(0);
  }
  } catch (error) {
    // A failed run cleans up exactly like a finished one and says why.
    console.error(error?.message ?? error);
    await finish(1);
  }
}
