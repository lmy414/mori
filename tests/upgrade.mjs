// Build an independent v0.5.0 checkout and set MORI_PREVIOUS_ROOT to its
// root. Uses only private extension copies; no native host registration.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { createBroker } from '../lib/broker.mjs';
import { ROOT } from '../lib/paths.mjs';
import { isolatedChromiumExtension } from '../lib/isolated-extension.mjs';
import { connectMcp } from './mcp-client.mjs';
import { until, fixtureAgent } from './latency-harness.mjs';

const previous = process.env.MORI_PREVIOUS_ROOT;
assert.ok(previous && path.isAbsolute(previous) && path.resolve(previous) !== ROOT, 'Set MORI_PREVIOUS_ROOT to a separate built v0.5.0 directory');
const old = await import(pathToFileURL(path.join(previous, 'lib/broker.mjs')).href);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mori-upgrade-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<title>Upgrade</title><input aria-label="Trial">');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/';

async function trial(label, currentHost, currentExtension, fresh = false) {
  console.log('Testing', label);
  const root = path.join(tmp, fresh ? 'clean' : 'persistent');
  const stateDir = path.join(root, 'host');
  await fs.mkdir(stateDir, { recursive: true });
  const agents = JSON.stringify({ agents: [fixtureAgent] });
  if (fresh || label === 'old') await fs.writeFile(path.join(stateDir, 'agents.json'), agents);
  const broker = await (currentHost ? createBroker : old.createBroker)({ stateDir, warmSessions: false });
  let browser, mcp;
  try {
    const source = path.join(currentExtension ? ROOT : previous, 'adapters/chromium/extension');
    const extension = await isolatedChromiumExtension(root, source);
    browser = await chromium.launchPersistentContext(path.join(root, 'profile'), {
      executablePath: process.env.EMAO_BROWSER_CHROME, headless: true, ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check'],
      env: { ...process.env, EMAO_BROWSER_STATE_DIR: stateDir },
    });
    const session = await browser.browser().newBrowserCDPSession();
    // Match a manual unpacked install. Chrome disables a debug-loaded
    // extension on runtime.reload() outside Developer mode.
    if (!fresh && label === 'old' && !/Edg\//.test((await session.send('Browser.getVersion')).userAgent)) {
      const management = await browser.newPage();
      await management.goto('chrome://extensions/');
      const toggle = management.locator('extensions-toolbar #devMode');
      if (await toggle.getAttribute('aria-pressed', { timeout: 4000 }) !== 'true' &&
          !await toggle.evaluate(node => node.checked)) await toggle.click({ timeout: 3000 });
      await management.close();
    }
    const { id } = await session.send('Extensions.loadUnpacked', { path: extension });
    const optionsUrl = 'chrome-extension://' + id + '/options.html';
    let setup = await browser.newPage();
    await setup.goto(optionsUrl, { timeout: 8000 });
    if (label === 'extension-only' || label === 'rollback') {
      // The extension ID and manifest version do not change. The browser
      // can retain a cached worker until an explicit extension reload.
      await setup.evaluate(() => { setTimeout(() => chrome.runtime.reload(), 50); });
      await until(() => setup.evaluate(() => !chrome.runtime?.id).catch(() => true), 'old extension stopped', 5000);
      if (!setup.isClosed()) await setup.close().catch(() => {});
      // With debugger-loaded unpacked extensions Chrome can unload the
      // package on reload. Load the same path and verify identity continuity.
      const loaded = await session.send('Extensions.loadUnpacked', { path: extension });
      assert.equal(loaded.id, id);
      let lastProbe;
      await until(async () => {
        // Chrome may close an extension page during reload. Retry only this
        // read-only probe, with a new tab each time.
        setup = await browser.newPage();
        try {
          await setup.goto(optionsUrl, { timeout: 2500 });
          if (await setup.evaluate(() => !!chrome.runtime?.id)) return true;
        } catch (error) { lastProbe = error.message.split('\n')[0]; }
        await setup.close().catch(() => {});
        return false;
      }, 'new options page', 4500, 250).catch(async error => {
        console.log('Reload diagnostics', lastProbe, (await session.send('Extensions.getExtensions').catch(() => null))?.extensions?.filter(e => e.id === id).map(e => [e.version, e.enabled]));
        throw error;
      });
    }
    await setup.evaluate(settings => chrome.storage.local.set(settings), {
      endpoint: { port: broker.port, token: broker.token }, emaoDefaultAgent: fixtureAgent.id, emaoLanguage: 'en-US',
      ...(label === 'old' && { groupPrefix: 'KeepMe', autoGroup: false, overlay: true, pointerMotion: 'off' }),
    });
    console.log('Configured', label);
    await until(async () => (await broker.perform({ action: 'browsers' })).browsers.length, 'browser handshake', 18000);
    await setup.close();
    mcp = await connectMcp(stateDir);
    const call = async args => {
      const result = await mcp.call(args, { timeout: 15000 });
      assert.ok(!result.isError, result.content[0]?.text);
      return result.structuredContent;
    };
    const inventory = await call({ action: 'browsers' });
    const registered = inventory.browsers[0];
    const status = await call({ action: 'status', browserId: registered.id });
    const mismatch = !currentHost || !currentExtension;
    assert.equal(!!(inventory.compatibilityWarning || registered.compatibilityWarning), mismatch);
    assert.equal(!!status.compatibilityWarning, mismatch);
    if (!fresh) {
      assert.equal(status.settings.autoGroup, false);
      assert.equal(status.settings.groupPrefix, 'KeepMe');
    }
    if (currentExtension) {
      assert.equal(status.settings.trajectory, fresh ? 'full' : 'reduced');
      const options = await browser.newPage();
      await options.goto('chrome-extension://' + id + '/options.html');
      const localStatus = await options.evaluate(() => chrome.runtime.sendMessage({ type: 'status' }));
      assert.equal(/builds differ|版本不匹配/.test(localStatus.lastError), !currentHost);
      if (!currentHost) await options.waitForFunction(() => /builds differ|版本不匹配/.test(document.querySelector('#connError')?.textContent), null, { timeout: 4000 });
      await options.close();
    }
    if (!currentExtension && !currentHost) {
      const legacyClient = await import(pathToFileURL(path.join(previous, 'tests/mcp-client.mjs')).href);
      const legacyMcp = await legacyClient.connectMcp(stateDir);
      try {
        assert.equal((await legacyMcp.call({ action: 'browsers' })).structuredContent.browsers[0].id, registered.id);
      } finally { await legacyMcp.client.close(); }
    }
    const page = await browser.newPage();
    await page.goto(url);
    const pageId = (await call({ action: 'list_pages' })).pages.find(item => item.url === url).id;
    await call({ action: 'fill', pageId, selector: 'input', text: label });
    assert.equal(await page.locator('input').inputValue(), label);
    assert.equal(await fs.readFile(path.join(stateDir, 'agents.json'), 'utf8'), agents);
    console.log('PASS', label, 'client warning', mismatch, 'extension', status.version, 'trajectory', status.settings.trajectory, 'first fill');
  } finally {
    console.log('Closing', label);
    await mcp?.client.close();
    await browser?.close();
    await broker.close();
    // Keep the path (the test extension identity), replace only the private
    // unpacked files, and leave profile and host data intact between steps.
    await fs.rename(path.join(root, 'extension'), path.join(root, label));
  }
}

try {
  await trial('fresh', true, true, true);
  await trial('old', false, false);
  await trial('host-only', true, false);
  await trial('extension-only', false, true);
  await trial('upgraded', true, true);
  await trial('rollback', false, false);
} finally {
  server.closeAllConnections();
  server.close();
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
}
