import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { createBroker } from '../lib/broker.mjs';
import { isolatedChromiumExtension } from './isolated-chromium.mjs';
import '../scripts/build-chromium-transport.mjs';

async function until(read, label) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await sleep(75);
  }
  throw Error('Timed out waiting for ' + label);
}

const dir = await mkdtemp(path.join(tmpdir(), 'mori-transport-'));
const stateDir = path.join(dir, 'state');
const site = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (req.url === '/child') return res.end('<title>Child</title><p>Frame only</p>');
  res.end(`<!doctype html><meta charset="utf-8"><title>Mori transport</title>
    <button style="position:absolute;left:10px;top:8px;width:140px;height:52px"
      onclick="document.querySelector('output').textContent=++window.count">Count</button>
    <output style="margin-left:160px">0</output><input aria-label="Draft">
    <iframe style="display:block;margin-top:90px" src="http://localhost:${site.address().port}/child"></iframe>
    <script>window.count = 0</script>`);
});
let broker, context, port;
try {
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const url = 'http://127.0.0.1:' + site.address().port + '/catalog';
  const extension = await isolatedChromiumExtension(dir);
  broker = await createBroker({ stateDir, warmSessions: false });
  context = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
    ...(process.env.EMAO_BROWSER_CHROME ? { executablePath: process.env.EMAO_BROWSER_CHROME } : { channel: 'msedge' }),
    headless: process.env.EMAO_BROWSER_HEADED !== '1', chromiumSandbox: true,
    ignoreDefaultArgs: ['--disable-extensions'], args: ['--load-extension=' + extension, '--site-per-process'],
    viewport: { width: 1100, height: 880 }
  });
  console.log('Browser', context.browser().version());
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 12000 });
  assert.ok(worker.url().endsWith('/bridge.js'));
  await worker.evaluate(endpoint => chrome.storage.local.set({ endpoint }), { port: broker.port, token: broker.token });
  const browserId = await until(async () => (await broker.perform({ action: 'browsers' })).browsers[0]?.id, 'extension');
  const task = { browserId, sessionId: 'transport', taskId: 'page' };
  const opened = await broker.perform({ ...task, action: 'open', url, newTab: true, front: true });
  const page = await until(() => context.pages().find(p => p.url() === url), 'task page');
  await page.waitForLoadState('networkidle');
  const info = (await broker.perform({ ...task, action: 'list_pages' })).pages.find(p => p.id === opened.pageId);
  const target = { ...task, pageId: info.id, tabId: info.tabId, revision: info.revision };
  for (const mismatch of [{ taskId: 'foreign' }, { revision: info.revision + 1 }, { pageId: 'stale' }]) {
    await assert.rejects(broker.openBrowserTransport({ ...target, ...mismatch }), /BROWSER_CONTROL_DISABLED|TAB_NOT_CONTROLLED/);
  }
  port = await broker.openBrowserTransport(target);
  assert.equal(await port.evaluate('document.title'), 'Mori transport');
  await assert.rejects(port.send('Browser.setDownloadBehavior'), { code: 'UNSUPPORTED_COMMAND' });
  await assert.rejects(port.send('Page.setDownloadBehavior'), { code: 'UNSUPPORTED_COMMAND' });
  await assert.rejects(port.send('DOM.setFileInputFiles'), { code: 'UNSUPPORTED_COMMAND' });
  await assert.rejects(port.send('Runtime.evaluate', { expression: '1' }, 'foreign'), { code: 'INVALID_FRAME' });
  const child = await until(() => port.listAttachedFrames().find(f => f.url?.endsWith('/child')), 'cross-site frame');
  assert.equal((await port.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, child.sessionId)).result.value, 'Child');
  assert.deepEqual((await port.evaluateInAllFrames('document.title')).sort(), ['Child', 'Mori transport']);
  console.log('Verified task, revision, command and child-session isolation');
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await port.send('Input.dispatchMouseEvent', { x: 44, y: 30, type,
      ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
  }
  assert.equal(await page.locator('output').textContent(), '1');
  page.on('dialog', () => {}); // The extension owns this test dialog.
  const shown = port.waitForEvent('Page.javascriptDialogOpening', 3000);
  await port.evaluate('setTimeout(() => alert("Fixture"), 50); true');
  assert.equal((await shown)?.message, 'Fixture');
  const hidden = port.waitForEvent('Page.javascriptDialogClosed', 3000);
  await port.send('Page.handleJavaScriptDialog', { accept: false });
  assert.ok(await hidden);
  assert.equal(port.pendingJavaScriptDialog(), undefined);
  console.log('Verified one click and Page dialog events');
  const pending = port.waitForEvent('Page.javascriptDialogOpening', 50);
  assert.equal(await pending, undefined);
  await port.resetConnection();
  assert.equal(await port.evaluate('window.count'), 1);
  await page.evaluate(() => document.querySelector('iframe').remove());
  await until(() => port.listAttachedFrames().length === 0, 'child detach');
  await assert.rejects(port.send('Runtime.enable', {}, child.sessionId), { code: 'INVALID_FRAME' });
  await broker.perform({ ...task, action: 'task_pause', paused: true });
  await assert.rejects(port.send('Input.insertText', { text: 'denied' }), { code: 'BROWSER_USER_TAKEOVER' });
  assert.equal(await page.locator('input').inputValue(), '');
  assert.equal(await page.locator('output').textContent(), '1');
  console.log('Verified reset, detached-frame rejection and immediate task takeover');
} finally {
  await port?.close().catch(() => {});
  await context?.close();
  await broker?.close();
  site.closeAllConnections();
  site.close();
  await rm(dir, { force: true, recursive: true, maxRetries: 4 });
}
