// Real-extension self test for the local program host and the trajectory tiers.
// Isolated profile, isolated broker, local page only. Run with:
//   node tests/local-actions.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { ROOT } from '../lib/paths.mjs';
import { healthy, requestAt } from '../lib/client.mjs';
import { createBroker } from '../lib/broker.mjs';
import { isolatedChromiumExtension } from './isolated-chromium.mjs';

const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mori-local-actions-'));
const stateDir = path.join(runDir, 'bridge');
const report = { startedAt: new Date().toISOString(), checks: [] };
const check = (name, condition, detail) => { assert.ok(condition, detail ? `${name}: ${detail}` : name); report.checks.push({ name, pass: true }); console.log(`PASS ${name}`); };
const until = async (fn, ms = 20000, interval = 100) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await new Promise(resolve => setTimeout(resolve, interval)); }
  throw Error('等待超时');
};
const page_html = await fs.readFile(path.join(ROOT, 'scripts', 'trial-page.html'));
// A variant whose target sits below the fold and whose first scroll inserts a
// block, so the preparation itself changes the page.
const lazy_html = `${page_html}
<style>html { overflow-anchor: none; }</style>
<div id="lazy-block-host"></div>
<div id="lazy-spacer" style="height:2400px"></div>
<input type="checkbox" id="far-tag"><label for="far-tag">远端标签</label>
<script>
  let lazyInserted = false;
  addEventListener('scroll', () => {
    if (lazyInserted) return;
    lazyInserted = true;
    // Lands while the pointer is still approaching, so the target moves after
    // the adapter took its reference position but before anything is dispatched.
    setTimeout(() => {
      const block = document.createElement('div');
      block.id = 'lazy-block';
      block.style.height = '320px';
      document.getElementById('lazy-block-host').appendChild(block);
    }, 90);
  }, { passive: true });
</script>`;
// A variant with one input behind a cover layer and a control that removes it.
const cover_html = `${page_html}
<input id="covered-title" type="text" aria-label="被遮挡标题">
<button id="remove-cover" type="button">移除遮挡</button>
<div id="cover" style="position:fixed;background:rgba(0,0,0,.55);z-index:2147483000"></div>
<script>
  (() => {
    const cover = document.getElementById('cover'), covered = document.getElementById('covered-title');
    const place = () => { const r = covered.getBoundingClientRect(); cover.style.left = r.x + 'px'; cover.style.top = r.y + 'px'; cover.style.width = r.width + 'px'; cover.style.height = r.height + 'px'; };
    place(); addEventListener('resize', place); addEventListener('scroll', place, { passive: true });
    document.getElementById('remove-cover').addEventListener('click', () => cover.remove());
    window.__coverWrites = 0;
    covered.addEventListener('input', () => { window.__coverWrites += 1; });
  })();
</script>`;
// A variant that counts writes, so a replay after a lost receipt is visible.
const receipt_html = `${page_html}
<script>
  window.__writes = 0;
  document.getElementById('title').addEventListener('input', () => { window.__writes += 1; });
</script>`;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(req.url?.startsWith('/lazy') ? lazy_html : req.url?.startsWith('/cover') ? cover_html : req.url?.startsWith('/receipt') ? receipt_html : page_html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

let context, endpoint;
try {
  endpoint = await createBroker({ stateDir, warmSessions: false });
  const candidates = [
    process.env.EMAO_BROWSER_CHROME,
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  let executablePath;
  for (const candidate of candidates) if (await fs.access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
  if (!executablePath) throw Error('未找到 Chrome 或 Edge。请设置 EMAO_BROWSER_CHROME。');
  const extension = await isolatedChromiumExtension(runDir);
  context = await chromium.launchPersistentContext(path.join(runDir, 'profile'), {
    executablePath, env: { ...process.env, EMAO_BROWSER_STATE_DIR: stateDir }, headless: true,
    ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check'],
    viewport: { width: 1280, height: 900 }, reducedMotion: 'no-preference',
  });
  const browserSession = await context.browser().newBrowserCDPSession();
  await browserSession.send('Extensions.loadUnpacked', { path: extension });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 20000 });
  await worker.evaluate(value => chrome.storage.local.set({ endpoint: value, emaoLanguage: 'zh-CN' }), { port: endpoint.port, token: endpoint.token });
  const browserId = await until(async () => worker.evaluate(() => chrome.storage.local.get('browserId')).then(async stored => {
    const list = await requestAt(endpoint, { action: 'browsers' });
    return list.browsers.some(browser => browser.id === stored.browserId) ? stored.browserId : null;
  }));
  const scope = { browserId, sessionId: 'local-actions', taskId: 'e2e' };
  const call = args => requestAt(endpoint, { ...scope, ...args });

  const status = await call({ action: 'status' });
  check('extension_negotiates_program_capabilities', status.features.observeViewport === 1 && status.features.planConditions === 1 && status.features.planRead === 1);
  check('default_trajectory_is_full_animation', status.settings.trajectory === 'full' && status.settings.overlay === true);

  const page = await context.newPage();
  await page.goto(url);
  await page.bringToFront();
  const target = await until(async () => (await call({ action: 'list_pages' })).pages.find(item => item.url === url));
  const pageId = target.id;

  // --- observe -------------------------------------------------------------
  const first = await call({ action: 'observe', pageId });
  check('observe_returns_short_refs_without_raw_dom', first.diff.mode === 'full' && first.controls.length > 8 && first.controls.every(control => /^e\d+$/.test(control.ref)));
  const names = first.controls.map(control => control.name);
  check('observe_sees_duplicate_named_buttons_and_shadow_dom', names.filter(name => name === '保存草稿').length === 2 && names.some(name => /Shadow 备注/.test(name)), JSON.stringify(names));
  const unchanged = await call({ action: 'observe', pageId });
  check('unchanged_page_returns_an_empty_delta', unchanged.diff.mode === 'delta' && unchanged.diff.unchanged === true && unchanged.controls === undefined);
  const viewport = await call({ action: 'observe', pageId, viewport: true, baseline: 'none' });
  check('viewport_observation_is_reported_as_applied', viewport.viewport.requested === true && viewport.viewport.applied === true);

  // --- one run request -----------------------------------------------------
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
  const started = Date.now();
  const run = await call({ action: 'run', pageId, operationId: 'e2e-1', plan });
  const elapsed = Date.now() - started;
  check('one_run_request_completes_the_known_steps', run.status === 'completed' && run.summary.saved === '已保存 1 次（save-primary）', JSON.stringify({ status: run.status, stopped: run.stopped, completed: run.completed, summary: run.summary }));
  check('page_state_matches_every_step', await page.locator('#title').inputValue() === 'Mori 本地试跑'
    && await page.locator('#category').inputValue() === '科技'
    && await page.locator('#tag-a').isChecked() && await page.locator('#tag-b').isChecked()
    && await page.locator('#menu-picked').textContent() === '目标选项'
    && await page.locator('#save-count').textContent() === '1');
  report.runMs = elapsed;

  const replay = await call({ action: 'run', pageId, operationId: 'e2e-1', plan });
  check('same_operation_id_returns_the_original_receipt_without_a_second_save', replay.status === 'completed' && await page.locator('#save-count').textContent() === '1');

  const result = await call({ action: 'result', pageId });
  check('result_is_read_only_and_reports_the_delta', result.status === 'completed' && result.safeToContinue === true
    && ['delta', 'full'].includes(result.observation.diff.mode) && await page.locator('#save-count').textContent() === '1');

  // --- ambiguity, stale observation, unsupported plan ----------------------
  const ambiguous = await call({ action: 'run', pageId, operationId: 'e2e-ambiguous', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿' },
    { action: 'fill', name: '标题', text: '不应写入' },
  ] } });
  check('ambiguous_target_stops_before_any_write', ambiguous.status === 'stopped' && /AMBIGUOUS_TARGET/.test(ambiguous.stopped.code ?? '')
    && await page.locator('#title').inputValue() === 'Mori 本地试跑' && await page.locator('#save-count').textContent() === '1');

  await page.reload();
  const afterReload = await until(async () => (await call({ action: 'list_pages' })).pages.find(item => item.url === url));
  const stale = await call({ action: 'run', pageId: afterReload.id, observationId: first.observationId, operationId: 'e2e-stale', plan: { version: 1, steps: [
    { action: 'fill', name: '标题', text: '导航后写入' },
  ] } });
  check('a_navigated_page_rejects_the_old_observation_without_writing', stale.status === 'stopped' && /STALE_TARGET|OBSERVATION/.test(stale.stopped.code ?? '')
    && await page.locator('#title').inputValue() === '');

  const fresh = await call({ action: 'observe', pageId: afterReload.id });
  const shadow = fresh.controls.find(control => /Shadow 备注/.test(control.name ?? ''));
  if (shadow) {
    const inShadow = await call({ action: 'run', pageId: afterReload.id, operationId: 'e2e-shadow', plan: { version: 1, steps: [
      { action: 'fill', ref: shadow.ref, text: '开放 Shadow 写入' },
    ] } });
    const value = await page.evaluate(() => document.getElementById('shadow-host').shadowRoot.getElementById('shadow-note').value);
    check('open_shadow_dom_target_is_reachable_by_fresh_ref', inShadow.status === 'completed' && value === '开放 Shadow 写入');
  } else {
    report.shadowDom = 'not exposed by this accessibility build';
  }
  const frame = fresh.frames?.find(item => item.frameId !== 0);
  if (frame) {
    const inFrame = await call({ action: 'run', pageId: afterReload.id, frameId: frame.frameId, operationId: 'e2e-frame', plan: { version: 1, steps: [
      { action: 'click', selector: '#frame-button' },
    ] } });
    const count = await page.frameLocator('#frame').locator('#frame-count').textContent();
    check('same_origin_frame_action_runs_under_its_own_identity', inFrame.status === 'completed' && count === '1');
  }

  // --- a new modal stops the plan before any background write --------------
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'modal-open';
    button.type = 'button';
    button.textContent = '打开模态框';
    button.addEventListener('click', () => {
      const dialog = document.createElement('dialog');
      dialog.id = 'unexpected-dialog';
      dialog.textContent = '模态确认';
      document.body.append(dialog);
      dialog.showModal();
    });
    document.body.append(button);
  });
  await call({ action: 'observe', pageId: afterReload.id });
  const titleBeforeModal = await page.locator('#title').inputValue();
  const modal = await call({ action: 'run', pageId: afterReload.id, operationId: 'e2e-modal', plan: { version: 1, steps: [
    { action: 'click', selector: '#modal-open' },
    { action: 'fill', name: '标题', text: '模态后不应写入' },
  ] } });
  check('a_new_modal_stops_the_plan_before_any_background_write',
    modal.status === 'stopped' && /UNEXPECTED_DIALOG/.test(modal.stopped.code ?? '') && await page.locator('#title').inputValue() === titleBeforeModal,
    JSON.stringify({ status: modal.status, stopped: modal.stopped, completed: modal.completed }));
  await page.evaluate(() => document.getElementById('unexpected-dialog')?.close());

  // --- a refusal before dispatch is not_sent, never unknown -----------------
  await call({ action: 'task_pause', pageId: afterReload.id, paused: true });
  const refused = await call({ action: 'run', pageId: afterReload.id, operationId: 'e2e-task-paused', plan: { version: 1, steps: [
    { action: 'fill', name: '标题', text: '暂停任务后不应写入' },
  ] } });
  check('a_task_pause_refusal_is_not_sent_not_unknown',
    refused.status === 'stopped' && refused.completed[0]?.outcome === 'not_sent' && refused.completed[0]?.sent === false
      && refused.stopped.reason !== 'unknown_outcome' && await page.locator('#title').inputValue() !== '暂停任务后不应写入',
    JSON.stringify({ status: refused.status, stopped: refused.stopped, first: refused.completed[0] }));
  await call({ action: 'task_pause', pageId: afterReload.id, paused: false });

  // --- a frame-scoped condition is read inside its own frame ---------------
  if (frame) {
    const scoped = await call({ action: 'run', pageId: afterReload.id, operationId: 'e2e-frame-condition', plan: { version: 1, steps: [
      { type: 'assert', condition: { frameId: frame.frameId, selector: '#frame-count', state: 'text', text: '1' } },
    ] } });
    check('a_frame_scoped_condition_is_read_inside_its_frame', scoped.status === 'completed', JSON.stringify({ status: scoped.status, stopped: scoped.stopped }));
  }

  // --- trajectory tiers ----------------------------------------------------
  const internals = () => worker.evaluate(async tabId => (await chrome.scripting.executeScript({ target: { tabId }, func: () => {
    const host = document.querySelector('emao-overlay');
    const root = host && chrome.dom.openOrClosedShadowRoot(host);
    if (!root) return null;
    const button = root.querySelector('button.stop'), rect = button.getBoundingClientRect();
    return {
      pointer: !root.querySelector('.pointer').hidden, motion: root.querySelector('.layer').dataset.motion,
      presence: !root.querySelector('.presence').hidden, trail: root.querySelectorAll('.trail g').length,
      waiting: root.querySelector('.presence').classList.contains('waiting'), effects: root.querySelectorAll('.effect').length,
      button: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, red: getComputedStyle(button).backgroundColor },
      bottom: rect.y > innerHeight / 2,
    };
  } }))[0].result, Number(pageId.split(':t').at(-1)));

  await call({ action: 'observe', pageId: afterReload.id });
  const hover = call({ action: 'hover', pageId: afterReload.id, selector: '#save-primary' });
  const full = await until(async () => { const state = await internals(); return state?.pointer && state.motion === 'full' ? state : null; }, 8000, 50);
  await hover;
  check('full_tier_shows_pointer_bubble_and_bottom_stop_key', full.presence && full.button.red === 'rgb(209, 36, 47)' && full.bottom);

  await worker.evaluate(() => chrome.storage.local.set({ trajectory: 'reduced' }));
  const reducedHover = call({ action: 'hover', pageId: afterReload.id, selector: '#save-secondary' });
  const reduced = await until(async () => { const state = await internals(); return state?.motion === 'reduced' && state.pointer ? state : null; }, 8000, 50);
  await reducedHover;
  check('reduced_tier_keeps_a_static_pointer_and_no_trail', reduced.pointer && reduced.trail === 0);

  await worker.evaluate(() => chrome.storage.local.set({ trajectory: 'off' }));
  const offHover = call({ action: 'hover', pageId: afterReload.id, selector: '#save-primary' });
  const off = await until(async () => { const state = await internals(); return state && !state.pointer ? state : null; }, 8000, 50);
  await offHover;
  check('off_tier_hides_the_pointer_but_keeps_the_stop_key', !off.pointer && off.presence && off.trail === 0);

  await call({ action: 'observe', pageId: afterReload.id });
  const offClick = call({ action: 'click', pageId: afterReload.id, selector: '#save-secondary' });
  let offEffects = 0;
  const sampler = (async () => {
    for (let index = 0; index < 40; index += 1) {
      const state = await internals();
      offEffects = Math.max(offEffects, state?.effects ?? 0);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  })();
  await offClick;
  await sampler;
  check('off_tier_draws_no_click_ripple', offEffects === 0, `effects=${offEffects}`);

  // --- a host wait shows the waiting state and a broker pause interrupts it --
  await worker.evaluate(() => chrome.storage.local.set({ trajectory: 'full' }));
  await call({ action: 'observe', pageId: afterReload.id });
  const pausing = call({ action: 'run', pageId: afterReload.id, operationId: 'e2e-broker-pause', plan: { version: 1, steps: [
    { action: 'click', name: '打开菜单' },
    { type: 'waitFor', condition: { role: 'menuitem', name: '永不出现的选项', state: 'ready' }, timeout: 20000 },
    { action: 'fill', name: '标题', text: '暂停后不应写入' },
  ] } }).then(value => ({ value }), error => ({ error }));
  const waitingState = await until(async () => { const state = await internals(); return state?.waiting ? state : null; }, 8000, 50);
  check('a_host_wait_shows_the_waiting_state', waitingState.waiting === true && waitingState.presence === true);
  const pauseStarted = Date.now();
  await requestAt(endpoint, { browserId, action: 'setPaused', paused: true });
  const pauseMs = Date.now() - pauseStarted;
  const pausedOutcome = await pausing;
  const pausedWrites = pausedOutcome.value?.completed?.filter(receipt => receipt.kind === 'write') ?? [];
  check('a_broker_pause_interrupts_a_waiting_plan_without_queueing',
    pauseMs < 3000 && pausedOutcome.value?.status !== 'completed' && pausedWrites.every(receipt => receipt.action === 'click')
      && await page.locator('#title').inputValue() !== '暂停后不应写入',
    JSON.stringify({ pauseMs, error: pausedOutcome.error?.message, status: pausedOutcome.value?.status, stopped: pausedOutcome.value?.stopped }));
  await requestAt(endpoint, { browserId, action: 'setPaused', paused: false });

  const migrated = await worker.evaluate(async () => {
    await chrome.storage.local.remove(['trajectory', 'trajectoryNotice']);
    // An old off choice together with the retired quick pointer style: the off
    // choice wins and no hint is shown.
    await chrome.storage.local.set({ overlay: false, pointerMotion: 'snappy', showPresenceBar: true });
    return null;
  });
  assert.equal(migrated, null);
  const afterMigration = await call({ action: 'status' });
  const stored = await worker.evaluate(() => chrome.storage.local.get(['trajectory', 'trajectoryNotice', 'overlay', 'pointerMotion', 'showPresenceBar']));
  check('legacy_switches_migrate_to_one_setting_and_are_removed', afterMigration.settings.trajectory === 'off'
    && afterMigration.settings.trajectoryNotice === undefined
    && stored.trajectory === 'off' && stored.trajectoryNotice === undefined
    && stored.overlay === undefined && stored.pointerMotion === undefined && stored.showPresenceBar === undefined,
    JSON.stringify({ settings: afterMigration.settings, stored }));

  // --- a retired quick pointer style gets one light hint -------------------
  await worker.evaluate(async () => {
    await chrome.storage.local.remove(['trajectory', 'trajectoryNotice']);
    await chrome.storage.local.set({ overlay: true, pointerMotion: 'snappy', showPresenceBar: true });
    return null;
  });
  const afterSnappy = await call({ action: 'status' });
  check('a_retired_pointer_style_keeps_the_default_tier_and_gets_one_hint',
    afterSnappy.settings.trajectory === 'full' && afterSnappy.settings.trajectoryNotice === 'snappy',
    JSON.stringify(afterSnappy.settings));
  const hintId = await worker.evaluate(() => chrome.runtime.id);
  const hintPage = await context.newPage();
  await hintPage.goto(`chrome-extension://${hintId}/options.html`);
  await hintPage.waitForFunction(() => document.documentElement.dataset.ready !== undefined, null, { timeout: 20000 }).catch(() => {});
  // The trajectory row lives in the automation tab.
  await hintPage.locator('#tab-automation').click();
  const hintShown = await hintPage.locator('#trajectoryNotice').isVisible();
  check('the_hint_is_shown_in_the_settings', hintShown === true);
  await hintPage.locator('#trajectoryNoticeDismiss').click();
  const dismissed = await until(async () => {
    const settings = (await call({ action: 'status' })).settings;
    return settings.trajectoryNotice === undefined ? settings : null;
  }, 8000, 100).catch(() => null);
  check('the_hint_is_removed_after_dismissal',
    dismissed !== null && dismissed.trajectory === 'full' && (await hintPage.locator('#trajectoryNotice').isVisible()) === false,
    JSON.stringify({ dismissed, visible: await hintPage.locator('#trajectoryNotice').isVisible() }));
  await hintPage.close();
  await page.bringToFront();

  // --- an explicit click on the already selected tier persists --------------
  await worker.evaluate(() => chrome.storage.local.remove(['trajectory']));
  const extensionId = await worker.evaluate(() => chrome.runtime.id);
  const optionsPage = await context.newPage();
  await optionsPage.goto(`chrome-extension://${extensionId}/options.html`);
  await optionsPage.waitForFunction(() => {
    const input = document.querySelector('#trajectory input[value="full"]');
    return Boolean(input) && !input.disabled && !input.closest('fieldset')?.disabled;
  }, null, { timeout: 10000 });
  const explicitBefore = (await call({ action: 'status' })).settings.trajectoryExplicit;
  // The segmented control hides the radio itself, so activate it directly.
  const geometry = await optionsPage.evaluate(() => {
    const input = document.querySelector('#trajectory input[value="full"]');
    const box = input.closest('label').getBoundingClientRect();
    input.click();
    return { checked: input.checked, width: box.width, height: box.height };
  });
  const explicitAfter = await until(async () => {
    const settings = (await call({ action: 'status' })).settings;
    return settings.trajectoryExplicit === true ? settings : null;
  }, 5000, 100).catch(() => null);
  const storedTier = await worker.evaluate(() => chrome.storage.local.get(['trajectory']));
  check('an_explicit_click_on_the_selected_tier_persists',
    explicitBefore === false && geometry.checked === true && explicitAfter?.trajectory === 'full' && storedTier.trajectory === 'full',
    JSON.stringify({ explicitBefore, geometry, explicitAfter, storedTier }));
  await optionsPage.close();
  await page.bringToFront();

  await worker.evaluate(() => chrome.storage.local.set({ trajectory: 'full' }));

  // --- stop key cancels a waiting plan with zero later writes --------------
  const waiting = call({ action: 'run', pageId: afterReload.id, operationId: 'e2e-stop', plan: { version: 1, steps: [
    { action: 'click', name: '打开菜单' },
    { type: 'waitFor', condition: { role: 'menuitem', name: '永不出现的选项', state: 'ready' }, timeout: 20000 },
    { action: 'fill', name: '标题', text: '停止后不应写入' },
  ] } }).then(value => ({ value }), error => ({ error }));
  const key = await until(async () => { const state = await internals(); return state?.presence ? state : null; }, 8000, 50);
  await page.mouse.click(key.button.x, key.button.y);
  const outcome = await waiting;
  const paused = await call({ action: 'status' });
  const writes = outcome.value?.completed?.filter(receipt => receipt.kind === 'write') ?? [];
  check('the_stop_key_cancels_a_waiting_plan_and_pauses_the_browser',
    paused.paused === true && !outcome.value || outcome.value.status !== 'completed',
    JSON.stringify({ error: outcome.error?.message, status: outcome.value?.status, stopped: outcome.value?.stopped, paused: paused.paused }));
  check('no_write_runs_after_the_takeover', await page.locator('#title').inputValue() !== '停止后不应写入'
    && writes.every(receipt => receipt.action === 'click'), JSON.stringify(writes));
  await requestAt(endpoint, { browserId, action: 'setPaused', paused: false });

  // --- fixed flow vs dynamic flow, separated by the reported breakdown ------
  await page.reload();
  const measured = await until(async () => (await call({ action: 'list_pages' })).pages.find(item => item.url === url));
  const measuredId = measured.id;
  await call({ action: 'observe', pageId: measuredId });
  const fixedPlan = { version: 1, steps: [
    { action: 'fill', name: '标题', text: '固定流程' },
    { action: 'select', name: '分类', text: '生活' },
    { action: 'check', name: '标签 B', checked: true },
    { action: 'click', selector: '#save-secondary' },
    { type: 'extract', name: 'saved', from: { selector: '#status', property: 'text' } },
  ] };
  const dynamicPlan = { version: 1, steps: [
    { action: 'click', name: '打开菜单' },
    { type: 'waitFor', condition: { role: 'menuitem', name: '目标选项', state: 'ready' }, timeout: 2000 },
    { action: 'click', role: 'menuitem', name: '目标选项' },
  ] };
  const measure = async (label, plan, rounds) => {
    const samples = [];
    for (let index = 0; index < rounds; index += 1) {
      const started = Date.now();
      const value = await call({ action: 'run', pageId: measuredId, operationId: `e2e-${label}-${index}`, plan });
      samples.push({ ms: Date.now() - started, status: value.status, timing: value.limits?.timing ?? null });
    }
    report[label] = samples;
    return samples;
  };
  const fixed = await measure('fixedFlow', fixedPlan, 3);
  const dynamic = await measure('dynamicFlow', dynamicPlan, 3);
  check('fixed_and_dynamic_flows_report_separate_timing',
    fixed.every(sample => sample.status === 'completed' && sample.timing && typeof sample.timing.dispatchMs === 'number')
      && dynamic.every(sample => sample.status === 'completed' && sample.timing),
    JSON.stringify({ fixed, dynamic }));

  // --- a refusal before the page changed anything is not_sent --------------
  const shiftUrl = `${url}?shift=1`;
  await page.goto(shiftUrl);
  const shifted = await until(async () => (await call({ action: 'list_pages' })).pages.find(item => item.url === shiftUrl));
  const shiftId = shifted.id;
  await call({ action: 'observe', pageId: shiftId });
  const shiftPlan = { version: 1, steps: [
    { action: 'select', name: '分类', text: '科技' },
    { action: 'check', name: '标签 A', checked: true },
  ] };
  const shiftRun = await call({ action: 'run', pageId: shiftId, operationId: 'e2e-stage-refused', plan: shiftPlan });
  const refusedReceipt = shiftRun.completed?.at(-1);
  check('a_refusal_before_the_page_changed_anything_is_not_sent',
    shiftRun.status === 'stopped' && refusedReceipt?.action === 'check' && refusedReceipt.outcome === 'not_sent'
      && refusedReceipt.sent === false && refusedReceipt.stage === 'adapter_before_dispatch'
      && shiftRun.stopped?.beforeDispatch === true && (await page.locator('#tag-a').isChecked()) === false,
    JSON.stringify({ status: shiftRun.status, stopped: shiftRun.stopped, receipts: shiftRun.completed }));

  const replayed = await call({ action: 'run', pageId: shiftId, operationId: 'e2e-stage-refused', plan: shiftPlan });
  check('a_refused_operation_is_not_replayed',
    replayed.status === 'stopped' && (await page.locator('#tag-a').isChecked()) === false,
    JSON.stringify({ status: replayed.status, stopped: replayed.stopped }));

  await new Promise(resolve => setTimeout(resolve, 2400));
  await call({ action: 'observe', pageId: shiftId, baseline: 'none' });
  const settled = await call({ action: 'run', pageId: shiftId, operationId: 'e2e-stage-settled', plan: { version: 1, steps: [
    { action: 'check', name: '标签 A', checked: true },
  ] } });
  check('a_fresh_observation_after_the_layout_settles_completes_once',
    settled.status === 'completed' && (await page.locator('#tag-a').isChecked()) === true,
    JSON.stringify({ status: settled.status, stopped: settled.stopped, completed: settled.completed }));

  // --- a refusal whose preparation changed the page must not deny it (B5) ---
  const lazyUrl = `${url}lazy`;
  const lazyPage = await context.newPage();
  await lazyPage.goto(lazyUrl);
  await lazyPage.bringToFront();
  const lazyId = (await until(async () => (await call({ action: 'list_pages' })).pages.find(item => item.url === lazyUrl))).id;
  await call({ action: 'observe', pageId: lazyId, baseline: 'none' });
  const lazyRun = await call({ action: 'run', pageId: lazyId, operationId: 'e2e-prep-changed', plan: { version: 1, steps: [
    { action: 'check', selector: '#far-tag', checked: true },
  ] } });
  const lazyState = await lazyPage.evaluate(() => ({
    block: document.getElementById('lazy-block')?.getBoundingClientRect().height ?? 0,
    checked: document.getElementById('far-tag').checked,
  }));
  check('a_refusal_whose_preparation_changed_the_page_reports_only_the_missing_write',
    lazyRun.status === 'stopped' && lazyRun.completed[0]?.outcome === 'not_sent' && lazyRun.completed[0]?.sent === false
      && lazyRun.stopped?.beforeDispatch === true && lazyRun.stopped?.pageMayHaveChanged === true
      && /可能已经改变页面/.test(lazyRun.next) && /调整剩余计划/.test(lazyRun.next)
      && !/页面没有因此变化/.test(lazyRun.next) && lazyState.checked === false && lazyState.block > 0,
    JSON.stringify({ status: lazyRun.status, completed: lazyRun.completed, stopped: lazyRun.stopped, next: lazyRun.next, lazyState }));

  // --- opening a page answers with its observation, so a plan can follow ------
  const directUrl = `${url}direct`;
  const opened = await call({ action: 'open', url: directUrl, newTab: true });
  const directPlan = await call({ action: 'run', pageId: opened.pageId, operationId: 'e2e-open-then-run', plan: { version: 1, steps: [
    { action: 'fill', selector: '#title', text: '打开即计划', expect: { selector: '#title', state: 'value', text: '打开即计划' } },
  ] } });
  check('an_open_carries_the_observation_a_plan_needs_without_another_turn',
    opened.observation && Array.isArray(opened.observation.controls) && opened.observation.controls.length > 0
      && opened.currentPageId === opened.pageId && /不必再 observe/.test(opened.next ?? '')
      && directPlan.status === 'completed' && directPlan.completed[0]?.outcome === 'verified',
    JSON.stringify({ pageId: opened.pageId, controls: opened.observation?.controls?.length, next: opened.next, status: directPlan.status, completed: directPlan.completed }));

  // --- a cover layer over an input must stop the write (single, batch, plan) -
  const coverUrl = `${url}cover`;
  const coverPage = await context.newPage();
  await coverPage.goto(coverUrl);
  await coverPage.bringToFront();
  const coverId = (await until(async () => (await call({ action: 'list_pages' })).pages.find(item => item.url === coverUrl))).id;
  await call({ action: 'observe', pageId: coverId, baseline: 'none' });
  const coverState = () => coverPage.evaluate(() => ({
    value: document.getElementById('covered-title').value,
    writes: window.__coverWrites,
    covered: Boolean(document.getElementById('cover')),
  }));
  const attempt = (args) => call(args).then(result => ({ result }), error => ({ error: error.message }));
  const single = await attempt({ action: 'fill', pageId: coverId, selector: '#covered-title', text: '不应写入' });
  const batch = await attempt({ action: 'batch', pageId: coverId, steps: [{ action: 'fill', selector: '#covered-title', text: '不应写入' }] });
  const planned = await attempt({ action: 'run', pageId: coverId, operationId: 'e2e-cover-plan', plan: { version: 1, steps: [
    { action: 'fill', selector: '#covered-title', text: '不应写入', expect: { selector: '#covered-title', state: 'value', text: '不应写入' } },
  ] } });
  const occludedState = await coverState();
  check('a_cover_layer_over_an_input_stops_a_single_step_a_batch_and_a_plan',
    /TARGET_OCCLUDED/.test(single.error ?? '') && /TARGET_OCCLUDED/.test(batch.error ?? JSON.stringify(batch.result ?? {}))
      && planned.result?.status === 'stopped' && planned.result?.completed?.[0]?.outcome === 'not_sent'
      && occludedState.value === '' && occludedState.writes === 0 && occludedState.covered === true,
    JSON.stringify({ single, batch, planned, occludedState }));

  // The same page, an uncovered control: no false rejection.
  const uncovered = await attempt({ action: 'fill', pageId: coverId, selector: '#title', text: '未被遮挡' });
  check('an_uncovered_control_on_the_same_page_still_takes_the_write',
    !uncovered.error && (await coverPage.locator('#title').inputValue()) === '未被遮挡',
    JSON.stringify(uncovered));

  // The same refusal with the trajectory animation switched off.
  await worker.evaluate(() => chrome.storage.local.set({ trajectory: 'off' }));
  await new Promise(resolve => setTimeout(resolve, 400));
  const offAttempt = await attempt({ action: 'fill', pageId: coverId, selector: '#covered-title', text: '关闭档也不应写入' });
  const offState = await coverState();
  check('the_cover_refusal_does_not_depend_on_the_trajectory_tier',
    /TARGET_OCCLUDED/.test(offAttempt.error ?? '') && offState.value === '' && offState.writes === 0,
    JSON.stringify({ offAttempt, offState }));
  await worker.evaluate(() => chrome.storage.local.set({ trajectory: 'full' }));
  await new Promise(resolve => setTimeout(resolve, 400));

  // After the cover is gone, the next action writes exactly once.
  await call({ action: 'click', pageId: coverId, selector: '#remove-cover' });
  const after = await attempt({ action: 'fill', pageId: coverId, selector: '#covered-title', text: '解除后一次' });
  const finalState = await coverState();
  check('after_the_cover_is_removed_a_new_action_writes_exactly_once',
    !after.error && finalState.covered === false && finalState.value === '解除后一次' && finalState.writes === 1,
    JSON.stringify({ after, finalState }));

  // --- the local trial entry exits by itself after a successful run --------
  const trialRun = await new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'trial.mjs'), '--run', '--state-dir', stateDir], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    const started = Date.now();
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: 'timeout', output, ms: Date.now() - started }); }, 120000);
    child.on('exit', code => { clearTimeout(timer); resolve({ code, output, ms: Date.now() - started }); });
  });
  report.trial = { code: trialRun.code, ms: trialRun.ms, tail: trialRun.output.slice(-600) };
  check('the_trial_entry_exits_by_itself_after_a_successful_run',
    trialRun.code === 0 && /run：completed/.test(trialRun.output) && /summary：/.test(trialRun.output),
    JSON.stringify(report.trial));

  // --- a trial run that stopped half way must not look successful (N8b) ----
  // Every document opened from now on drops the click that reaches the primary
  // save button, so the trial's own wait for the saved state cannot be met.
  await context.addInitScript(() => {
    document.addEventListener('click', event => {
      if (event.target?.closest?.('#save-primary')) { event.stopImmediatePropagation(); event.preventDefault(); }
    }, true);
  });
  const stoppedTrial = await new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'trial.mjs'), '--run', '--state-dir', stateDir], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    const started = Date.now();
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: 'timeout', output, ms: Date.now() - started }); }, 120000);
    child.on('exit', code => { clearTimeout(timer); resolve({ code, output, ms: Date.now() - started }); });
  });
  report.stoppedTrial = { code: stoppedTrial.code, ms: stoppedTrial.ms, tail: stoppedTrial.output.slice(-600) };
  check('a_trial_run_that_stopped_exits_nonzero_and_says_so',
    stoppedTrial.code === 2 && /run：stopped/.test(stoppedTrial.output) && /未完成或未核实/.test(stoppedTrial.output)
      && /result：/.test(stoppedTrial.output)
      // The stopped run only reclaims what it started: the service that was
      // already running is still there.
      && (await healthy(stateDir)) !== null,
    JSON.stringify(report.stoppedTrial));

  // --- a compact read is locatable, warnings survive, a screenshot is bounded -
  const compactObs = await call({ action: 'observe', pageId, baseline: 'none' });
  const fullSnap = await call({ action: 'snapshot', pageId, compact: false, limit: 150, maxText: 4000 });
  const shot = await call({ action: 'screenshot', pageId });
  const rawShot = await call({ action: 'screenshot', pageId, raw: true });
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  report.sizes = { compactObservationBytes: bytes(compactObs), fullSnapshotBytes: bytes(fullSnap), screenshotBytes: shot.bytes, rawScreenshotBytes: rawShot.bytes };
  check('a_compact_observation_stays_locatable_and_a_screenshot_is_bounded',
    Array.isArray(compactObs.outline) && compactObs.outline.some(item => item.role === 'heading')
      && Array.isArray(compactObs.alerts) && compactObs.alerts.length > 0
      && shot.mimeType === 'image/jpeg' && shot.truncated === true && shot.coordinates?.pixelRatio === shot.pixelRatio
      && /pixelRatio/.test(shot.coordinates?.imageToPage ?? '') && /页面坐标/.test(shot.coordinates?.viewportToPage ?? '')
      && rawShot.mimeType === 'image/png' && rawShot.truncated !== true
      // Each capture must match the region it declares, whatever the window size
      // was at that moment.
      && rawShot.imageSize?.width === Math.round(rawShot.page.width * rawShot.pixelRatio)
      && shot.imageSize?.width === Math.round(shot.page.width * shot.pixelRatio)
      && bytes(compactObs) < bytes(fullSnap),
    JSON.stringify({ sizes: report.sizes, outline: compactObs.outline, alerts: compactObs.alerts, shot: { ...shot, file: undefined, data: undefined }, raw: { ...rawShot, file: undefined, data: undefined } }));

  // --- a real disconnect, a lost receipt and the recovery -------------------
  const receiptUrl = `${url}receipt`;
  const receiptPage = await context.newPage();
  await receiptPage.goto(receiptUrl);
  await receiptPage.bringToFront();
  const lostScope = { browserId, sessionId: 'local-actions', taskId: 'receipt' };
  const lostCall = args => requestAt(endpoint, { ...lostScope, ...args });
  const receiptId = (await until(async () => (await lostCall({ action: 'list_pages' })).pages.find(item => item.url === receiptUrl))).id;
  // An explicit target becomes this task's page, and the next call may omit it.
  await lostCall({ action: 'observe', pageId: receiptId, baseline: 'none' });
  const bound = await lostCall({ action: 'snapshot' }).then(result => ({ pageId: result.pageId, source: result.pageSource }), error => ({ error: error.message }));
  const lostPlan = { version: 1, steps: [
    { action: 'fill', selector: '#title', text: '回执丢失' },
    { type: 'waitFor', condition: { selector: '#never-there', state: 'ready' }, timeout: 20000 },
  ] };
  let lostSettled = null;
  const inFlight = lostCall({ action: 'run', pageId: receiptId, operationId: 'e2e-receipt-lost', plan: lostPlan })
    .then(result => { lostSettled = { result }; return lostSettled; }, error => { lostSettled = { error: error.message }; return lostSettled; });
  try {
    await until(async () => (await receiptPage.locator('#title').inputValue()) === '回执丢失', 15000);
  } catch (error) {
    throw Error(`写入没有发生：${JSON.stringify({ lostSettled, value: await receiptPage.locator('#title').inputValue().catch(() => null) })}`);
  }
  // The browser received the write; the reply never reaches the host.
  const port = endpoint.port;
  await endpoint.close();
  endpoint = null;
  const lostOutcome = await inFlight;
  endpoint = await createBroker({ stateDir, port, warmSessions: false });
  await worker.evaluate(value => chrome.storage.local.set({ endpoint: value }), { port: endpoint.port, token: endpoint.token });
  const reconnected = await until(async () => {
    const list = await requestAt(endpoint, { action: 'browsers' }).catch(() => ({ browsers: [] }));
    return list.browsers?.length ? list : null;
  }, 40000);
  const implicit = await requestAt(endpoint, { ...lostScope, action: 'snapshot' }).then(result => ({ pageId: result.pageId }), error => ({ error: error.message }));
  const lostStored = await requestAt(endpoint, { ...lostScope, action: 'result', operationId: 'e2e-receipt-lost' });
  const resubmitted = await requestAt(endpoint, { ...lostScope, pageId: receiptId, action: 'run', operationId: 'e2e-receipt-lost', plan: lostPlan })
    .then(result => ({ status: result.status }), error => ({ error: error.message }));
  const afterRecovery = await requestAt(endpoint, { ...lostScope, pageId: receiptId, action: 'snapshot' }).then(result => ({ pageId: result.pageId }), error => ({ error: error.message }));
  const writeCount = await receiptPage.evaluate(() => window.__writes);
  report.reconnect = { bound, lostOutcome, implicit, stored: { status: lostStored.status, safeToContinue: lostStored.safeToContinue }, replay: resubmitted, afterRecovery, writes: writeCount };
  check('a_disconnect_re_handshakes_and_the_old_task_page_is_not_reused',
    bound.pageId === receiptId && bound.source === 'task' && reconnected.browsers.length === 1
      && /EXPLICIT_TARGET_REQUIRED/.test(implicit.error ?? ''),
    JSON.stringify(report.reconnect));
  check('a_lost_receipt_is_not_success_and_is_never_replayed',
    writeCount === 1 && lostStored.status !== 'completed' && lostStored.safeToContinue === false
      && (resubmitted.status === undefined || resubmitted.status !== 'completed') && /禁止重放|receipt_lost|unknown/.test(JSON.stringify(resubmitted) + JSON.stringify(lostStored)),
    JSON.stringify({ writes: writeCount, stored: { status: lostStored.status, next: lostStored.next }, replay: resubmitted }));
  check('a_new_safe_request_works_again_after_the_recovery',
    afterRecovery.pageId === receiptId, JSON.stringify(afterRecovery));

  report.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n全部 ${report.checks.length} 项通过；报告 ${path.join(runDir, 'report.json')}`);
} finally {
  await context?.close();
  await endpoint?.close();
  server.close();
  if (!process.env.MORI_KEEP_RUN_DIR) await fs.rm(runDir, { recursive: true, force: true });
}
