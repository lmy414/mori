// Screenshots through the real external MCP against an isolated Chromium
// extension and a synthetic page.
//
//   node tests/screenshot-regression.mjs
//
// A screenshot must capture the region that was asked for and must say, in one
// shape, where that region is in page coordinates, what the visible area was,
// and the pixel ratio that maps image pixels back to the page. The image is
// measured pixel by pixel here, so a blank or shifted capture cannot pass.
//
// Isolated profile, private extension copy, private broker, 127.0.0.1 only.

import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { ROOT } from '../lib/paths.mjs';
import { createBroker } from '../lib/broker.mjs';
import { isolatedChromiumExtension } from '../lib/isolated-extension.mjs';
import { connectMcp } from './mcp-client.mjs';

const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mori-shot-'));
const stateDir = path.join(runDir, 'bridge');
const evidenceDir = process.env.MORI_SHOT_EVIDENCE ?? null;
const report = { startedAt: new Date().toISOString(), checks: [] };
// Every check is recorded and the run continues, so one defect does not hide
// the others in a before/after comparison.
const check = (name, condition, detail) => {
  const pass = Boolean(condition);
  report.checks.push({ name, pass, ...(pass ? {} : { detail: detail === undefined ? null : detail }) });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (fn, ms = 20000, interval = 100) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(interval); }
  throw Error('等待超时');
};

// A synthetic page with known geometry: a green block at page (400,2000), a
// wide block to the right, and a 2400x1600 element with an anchor at each end.
const pageHtml = `<!doctype html><meta charset=utf-8><title>shot</title>
<style>html,body{margin:0;padding:0;background:#ffffff}
.m{position:absolute;width:40px;height:40px}
.t{position:absolute;width:300px;height:120px;background:#00ff00}</style>
<div id="r1" class="m" style="left:100px;top:100px;background:#ff0000"></div>
<div id="top" class="t" style="left:400px;top:100px"><div id="r3" class="m" style="left:10px;top:10px;background:#ff0000"></div></div>
<div id="target" class="t" style="left:400px;top:2000px"><div id="r2" class="m" style="left:10px;top:10px;background:#ff0000"></div></div>
<div id="wide" class="t" style="left:2400px;top:2000px"><div id="r4" class="m" style="left:10px;top:10px;background:#ff0000"></div></div>
<div id="big" style="position:absolute;left:0;top:3000px;width:2400px;height:1600px;background:#eeeeee">
  <div id="big-top" class="m" style="left:20px;top:20px;background:#ff0000"></div>
  <div id="big-bottom" class="m" style="left:2340px;top:1540px;background:#0000ff"></div>
</div>
<div id="bg" style="position:absolute;left:0;top:0;width:4000px;height:6000px;background:#ffffff;z-index:-1"></div>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(pageHtml);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

let context, broker, mcp, decoder;
try {
  broker = await createBroker({ stateDir, warmSessions: false });
  const candidates = [
    process.env.EMAO_BROWSER_CHROME,
    chromium.executablePath?.(),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  let executablePath = null;
  for (const candidate of candidates) if (await fs.access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
  if (!executablePath) throw Error('未找到可用的 Chromium。请设置 EMAO_BROWSER_CHROME。');
  const extension = await isolatedChromiumExtension(runDir);
  context = await chromium.launchPersistentContext(path.join(runDir, 'profile'), {
    executablePath, headless: true, deviceScaleFactor: 1,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--no-first-run', '--no-default-browser-check', '--enable-unsafe-extension-debugging'],
    env: { ...process.env, EMAO_BROWSER_STATE_DIR: stateDir },
    viewport: { width: 1600, height: 1200 },
  });
  await (await context.browser().newBrowserCDPSession()).send('Extensions.loadUnpacked', { path: extension });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 30000 });
  await worker.evaluate(value => chrome.storage.local.set({ endpoint: value, emaoLanguage: 'zh-CN' }), { port: broker.port, token: broker.token });
  const browserId = await until(async () => {
    const list = await broker.perform({ action: 'browsers' }).catch(() => ({ browsers: [] }));
    return list.browsers?.[0]?.id ?? null;
  });

  // The real external MCP process, exactly what a model talks to.
  mcp = await connectMcp(stateDir);
  const call = async args => {
    const reply = await mcp.call({ browserId, taskId: 'shot', ...args });
    const image = reply.content?.find(item => item.type === 'image');
    const text = reply.content?.find(item => item.type === 'text');
    let structured = reply.structuredContent;
    if (!structured && text?.text) { try { structured = JSON.parse(text.text); } catch { /* error text */ } }
    return { isError: reply.isError === true, structured, image, serialized: JSON.stringify(structured ?? {}), error: reply.isError ? (text?.text ?? '') : null };
  };

  const tab = await context.newPage();
  await tab.goto(url);
  await tab.bringToFront();
  const pageId = (await until(async () => (await call({ action: 'list_pages' })).structured?.pages?.find(page => page.url === url)))?.id;
  decoder = await context.newPage();

  // Measure an image: colour counts and the bounding box of each colour.
  const measure = async (base64, mimeType) => decoder.evaluate(async ({ base64, mimeType }) => {
    const image = new Image();
    image.src = `data:${mimeType || 'image/png'};base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const boxes = { red: null, green: null, blue: null };
    const counts = { red: 0, green: 0, blue: 0, white: 0 };
    const grow = (key, x, y) => {
      const box = boxes[key];
      if (!box) { boxes[key] = { x0: x, y0: y, x1: x, y1: y }; return; }
      if (x < box.x0) box.x0 = x; if (y < box.y0) box.y0 = y;
      if (x > box.x1) box.x1 = x; if (y > box.y1) box.y1 = y;
    };
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (r > 180 && g < 90 && b < 90) { counts.red += 1; grow('red', x, y); }
        else if (g > 180 && r < 90 && b < 90) { counts.green += 1; grow('green', x, y); }
        else if (b > 180 && r < 90 && g < 90) { counts.blue += 1; grow('blue', x, y); }
        else if (r > 235 && g > 235 && b > 235) counts.white += 1;
      }
    }
    const size = key => { const box = boxes[key]; return box ? { x: box.x0, y: box.y0, width: box.x1 - box.x0 + 1, height: box.y1 - box.y0 + 1 } : null; };
    return { width, height, counts, boxes: { red: size('red'), green: size('green'), blue: size('blue') } };
  }, { base64, mimeType });

  const geometry = () => tab.evaluate(() => {
    const rect = id => { const r = document.getElementById(id).getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height, vx: r.x, vy: r.y }; };
    return { scrollX, scrollY, innerWidth, innerHeight, dpr: devicePixelRatio,
      documentHeight: Math.max(document.body.scrollHeight, document.documentElement.scrollHeight),
      documentWidth: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth),
      target: rect('target'), top: rect('top'), wide: rect('wide'), big: rect('big'), bigTop: rect('big-top'), bigBottom: rect('big-bottom') };
  });

  const shot = async args => {
    const reply = await call({ action: 'screenshot', pageId, ...args });
    const meta = reply.structured ?? {};
    const base64 = reply.image?.data ?? (meta.data ?? null);
    let measured = null;
    if (base64) { try { measured = await measure(base64, reply.image?.mimeType ?? meta.mimeType); } catch (error) { measured = { error: error.message }; } }
    return { reply, meta, measured };
  };
  // Image pixel -> page coordinate, using only what the answer declared.
  const toPage = (meta, point) => {
    const ratio = meta.pixelRatio ?? meta.coordinates?.pixelRatio ?? (meta.image?.width && meta.page?.width ? meta.image.width / meta.page.width : null);
    const origin = meta.page ?? meta.clip ?? { x: meta.coordinates?.offsetX ?? 0, y: meta.coordinates?.offsetY ?? 0 };
    if (!(ratio > 0) || !point) return { x: NaN, y: NaN, missing: !(ratio > 0) ? 'pixelRatio' : 'point' };
    return { x: point.x / ratio + origin.x, y: point.y / ratio + origin.y };
  };
  const near = (a, b, tolerance = 6) => Math.abs(a - b) <= tolerance;

  // --- a scrolled viewport with a long side above the default limit ---------
  await tab.evaluate(() => window.scrollTo(0, 1460));
  await sleep(400);
  const geo = await geometry();
  const viewport = await shot({});
  report.viewport = { meta: { ...viewport.meta, data: undefined }, measured: viewport.measured };
  check('a_scrolled_viewport_screenshot_is_not_blank',
    viewport.measured && viewport.measured.counts.white < viewport.measured.width * viewport.measured.height
      && viewport.measured.counts.green > 1000,
    JSON.stringify(report.viewport));
  check('a_scrolled_viewport_screenshot_shows_the_visible_area_not_the_document_top',
    viewport.measured && viewport.measured.boxes.green
      && near(toPage(viewport.meta, viewport.measured.boxes.green).x, geo.target.x, 8)
      && near(toPage(viewport.meta, viewport.measured.boxes.green).y, geo.target.y, 8)
      && toPage(viewport.meta, viewport.measured.boxes.green).y > 1000,
    JSON.stringify({ green: viewport.measured?.boxes.green, page: toPage(viewport.meta, viewport.measured?.boxes.green ?? { x: 0, y: 0 }), target: geo.target, meta: { ...viewport.meta, data: undefined } }));
  check('a_viewport_screenshot_states_viewport_page_and_pixel_ratio',
    viewport.meta.viewport && viewport.meta.page && viewport.meta.imageSize
      && near(viewport.meta.viewport.y, geo.scrollY, 2) && near(viewport.meta.page.width, geo.innerWidth, 2)
      && viewport.meta.devicePixelRatio === geo.dpr
      && near(viewport.meta.pixelRatio, viewport.measured.width / viewport.meta.page.width, 0.02)
      && viewport.meta.imageSize.width === viewport.measured.width && viewport.meta.imageSize.height === viewport.measured.height,
    JSON.stringify({ viewport: viewport.meta.viewport, page: viewport.meta.page, image: viewport.meta.image, pixelRatio: viewport.meta.pixelRatio, dpr: viewport.meta.devicePixelRatio }));

  // --- the requested element, scrolled and partly outside the viewport -------
  const element = await shot({ selector: '#target' });
  report.element = { meta: { ...element.meta, data: undefined }, measured: element.measured };
  check('an_element_screenshot_captures_exactly_the_element',
    element.measured && element.measured.boxes.green
      && near(toPage(element.meta, element.measured.boxes.green).x, geo.target.x, 8)
      && near(toPage(element.meta, element.measured.boxes.green).y, geo.target.y, 8)
      && near(toPage(element.meta, element.measured.boxes.red).x, geo.target.x + 10, 8)
      && near(toPage(element.meta, element.measured.boxes.red).y, geo.target.y + 10, 8)
      && near(element.meta.page?.width ?? 0, geo.target.width, 2) && near(element.meta.page?.height ?? 0, geo.target.height, 2),
    JSON.stringify(report.element));

  // --- a screenshot must not move or change the page -------------------------
  const pageState = () => tab.evaluate(() => ({
    sx: scrollX, sy: scrollY, w: innerWidth, h: innerHeight,
    active: document.activeElement?.id || document.activeElement?.tagName || null,
    big: (() => { const r = document.getElementById('big').getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }; })(),
    target: (() => { const r = document.getElementById('target').getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }; })(),
  }));
  const stateBefore = await pageState();
  const untouched = await shot({ selector: '#big' });
  const stateAfter = await pageState();
  check('a_screenshot_does_not_scroll_focus_or_resize_the_page',
    untouched.reply.isError !== true
      && stateBefore.sx === stateAfter.sx && stateBefore.sy === stateAfter.sy
      && stateBefore.w === stateAfter.w && stateBefore.h === stateAfter.h
      && stateBefore.active === stateAfter.active
      && JSON.stringify(stateBefore.big) === JSON.stringify(stateAfter.big)
      && JSON.stringify(stateBefore.target) === JSON.stringify(stateAfter.target),
    JSON.stringify({ before: stateBefore, after: stateAfter, error: untouched.reply.error }));

  // --- an element larger than the viewport keeps both anchors ---------------
  const big = await shot({ selector: '#big' });
  report.big = { meta: { ...big.meta, data: undefined }, measured: big.measured };
  check('an_element_larger_than_the_viewport_keeps_its_top_and_bottom_anchors',
    big.measured && big.measured.boxes.red && big.measured.boxes.blue
      && near(toPage(big.meta, big.measured.boxes.red).x, geo.bigTop.x, 12)
      && near(toPage(big.meta, big.measured.boxes.red).y, geo.bigTop.y, 12)
      && near(toPage(big.meta, big.measured.boxes.blue).x, geo.bigBottom.x, 12)
      && near(toPage(big.meta, big.measured.boxes.blue).y, geo.bigBottom.y, 12),
    JSON.stringify(report.big));

  // --- horizontal scrolling --------------------------------------------------
  await tab.evaluate(() => window.scrollTo(2400, 1460));
  await sleep(400);
  const geoWide = await geometry();
  const wide = await shot({});
  check('a_horizontally_scrolled_viewport_is_captured_where_it_is',
    wide.measured && wide.measured.boxes.green
      && near(toPage(wide.meta, wide.measured.boxes.green).x, geoWide.wide.x, 8)
      && near(toPage(wide.meta, wide.measured.boxes.green).y, geoWide.wide.y, 8),
    JSON.stringify({ meta: { ...wide.meta, data: undefined }, measured: wide.measured, wide: geoWide.wide }));
  await tab.evaluate(() => window.scrollTo(0, 1460));
  await sleep(300);

  // --- the 1280 boundary -----------------------------------------------------
  await tab.setViewportSize({ width: 1280, height: 900 });
  await sleep(400);
  const boundary = await shot({});
  check('a_viewport_at_the_limit_is_not_scaled',
    boundary.meta.scale === 1 && boundary.measured && boundary.measured.width === 1280 && boundary.measured.height === 900,
    JSON.stringify({ meta: { ...boundary.meta, data: undefined }, measured: boundary.measured && { width: boundary.measured.width, height: boundary.measured.height } }));
  await tab.setViewportSize({ width: 1600, height: 1200 });
  await sleep(400);

  // --- a device pixel ratio above one ---------------------------------------
  const dprContext = await chromium.launchPersistentContext(path.join(runDir, 'profile-dpr'), {
    executablePath, headless: true, deviceScaleFactor: 2,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--no-first-run', '--no-default-browser-check', '--enable-unsafe-extension-debugging'],
    env: { ...process.env, EMAO_BROWSER_STATE_DIR: stateDir },
    viewport: { width: 1600, height: 1200 },
  });
  try {
    await (await dprContext.browser().newBrowserCDPSession()).send('Extensions.loadUnpacked', { path: extension });
    const dprWorker = dprContext.serviceWorkers()[0] || await dprContext.waitForEvent('serviceworker', { timeout: 30000 });
    await dprWorker.evaluate(value => chrome.storage.local.set({ endpoint: value, emaoLanguage: 'zh-CN' }), { port: broker.port, token: broker.token });
    const dprBrowserId = await until(async () => {
      const list = await broker.perform({ action: 'browsers' }).catch(() => ({ browsers: [] }));
      return list.browsers?.find(item => item.id !== browserId)?.id ?? null;
    });
    const dprTab = await dprContext.newPage();
    await dprTab.goto(url);
    await dprTab.bringToFront();
    await dprTab.evaluate(() => window.scrollTo(0, 1460));
    await sleep(400);
    const dprPageId = (await until(async () => (await mcp.call({ action: 'list_pages', browserId: dprBrowserId })).structuredContent?.pages?.find(page => page.url === url)))?.id;
    const dprGeo = await dprTab.evaluate(() => { const r = document.getElementById('target').getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, dpr: devicePixelRatio }; });
    const dprShot = await mcp.call({ action: 'screenshot', browserId: dprBrowserId, pageId: dprPageId, taskId: 'shot' });
    const dprMeta = dprShot.structuredContent ?? {};
    const dprImage = dprShot.content?.find(item => item.type === 'image');
    const dprMeasured = dprImage ? await measure(dprImage.data, dprImage.mimeType) : null;
    const dprRatio = dprMeta.pixelRatio ?? (dprMeasured && dprMeta.page?.width ? dprMeasured.width / dprMeta.page.width : null);
    report.dpr = { meta: { ...dprMeta, data: undefined }, measured: dprMeasured && { width: dprMeasured.width, height: dprMeasured.height, green: dprMeasured.boxes.green } };
    check('max_dimension_is_in_encoded_pixels_at_high_dpr', dprMeasured && Math.max(dprMeasured.width, dprMeasured.height) <= 1280);
    check('a_device_pixel_ratio_above_one_is_declared_and_maps_back',
      dprMeasured && dprRatio > 0 && dprMeta.devicePixelRatio === dprGeo.dpr
        && dprMeasured.boxes.green
        && near(dprMeasured.boxes.green.x / dprRatio + (dprMeta.page?.x ?? 0), dprGeo.x, 8)
        && near(dprMeasured.boxes.green.y / dprRatio + (dprMeta.page?.y ?? 0), dprGeo.y, 8),
      JSON.stringify(report.dpr));
  } finally { await dprContext.close(); }

  // --- options: defaults, raw, saveTo, observe:false and invalid input -------
  const defaults = await shot({});
  check('the_default_is_still_a_bounded_look',
    defaults.meta.mimeType === 'image/jpeg' && defaults.meta.truncated === true && (defaults.meta.imageSize?.width ?? defaults.meta.width) <= 1280,
    JSON.stringify({ mimeType: defaults.meta.mimeType, truncated: defaults.meta.truncated, image: defaults.meta.image }));
  check('image_bytes_are_distinct_from_the_encoded_length',
    defaults.meta.bytes === defaults.reply.image.data.length && defaults.meta.bytes === defaults.meta.base64Length
    && defaults.meta.imageBytes === Buffer.from(defaults.reply.image.data, 'base64').length);
  check('both_axes_map_back_to_the_page',
    defaults.meta.coordinates.imageToPage.includes('image.x / pixelRatio + page.x') && defaults.meta.coordinates.imageToPage.includes('image.y / pixelRatio + page.y')
    && defaults.meta.coordinates.viewportToPage.includes('viewport.x + viewportOrigin.x') && defaults.meta.coordinates.viewportToPage.includes('viewport.y + viewportOrigin.y'));
  const raw = await shot({ raw: true });
  check('raw_returns_the_original_png',
    raw.meta.mimeType === 'image/png' && raw.measured && raw.measured.width === 1600 && raw.measured.height === 1200 && raw.meta.truncated !== true,
    JSON.stringify({ mimeType: raw.meta.mimeType, imageSize: raw.meta.imageSize, truncated: raw.meta.truncated }));
  const limited = await shot({ maxDimension: 640, format: 'png' });
  check('max_dimension_and_format_are_honoured',
    limited.meta.mimeType === 'image/png' && limited.measured && limited.measured.width === 640 && limited.meta.scale < 1,
    JSON.stringify({ mimeType: limited.meta.mimeType, imageSize: limited.meta.imageSize, scale: limited.meta.scale, error: limited.reply.error }));

  const savePath = path.join(runDir, 'saved.png');
  const saved = await call({ action: 'screenshot', pageId, saveTo: savePath });
  const savedBytes = await fs.readFile(savePath).catch(() => null);
  // fullPage keeps its original meaning: the whole document, unlimited, PNG.
  const fullGeo = await geometry();
  const full = await shot({ fullPage: true });
  check('full_page_is_the_whole_document_as_an_unlimited_png',
    full.meta.mimeType === 'image/png' && full.meta.fullPage === true && full.meta.truncated === false
      && full.measured && full.meta.page.x === 0 && full.meta.page.y === 0
      && full.meta.page.height >= fullGeo.documentHeight - 1 && full.meta.page.width >= fullGeo.documentWidth - 1
      && full.measured.width === Math.round(full.meta.page.width * (full.meta.devicePixelRatio ?? 1))
      && full.measured.height === Math.round(full.meta.page.height * (full.meta.devicePixelRatio ?? 1)),
    JSON.stringify({ mimeType: full.meta.mimeType, fullPage: full.meta.fullPage, truncated: full.meta.truncated, page: full.meta.page, dpr: full.meta.devicePixelRatio, measured: full.measured && { width: full.measured.width, height: full.measured.height }, error: full.reply.error }));

  check('save_to_keeps_the_original_lossless_png_and_returns_no_image',
    savedBytes && savedBytes.subarray(0, 4).toString('hex') === '89504e47' && saved.image === undefined
      && saved.structured?.mimeType === 'image/png' && saved.structured?.saved === true,
    JSON.stringify({ magic: savedBytes?.subarray(0, 4).toString('hex'), hasImage: saved.image !== undefined, meta: saved.structured }));

  const overwrite = await call({ action: 'screenshot', pageId, saveTo: savePath });
  check('saving_never_overwrites_an_existing_file', overwrite.isError && /SCREENSHOT_SAVE_FAILED.*EEXIST/.test(overwrite.error)
    && savedBytes.equals(await fs.readFile(savePath)));
  const noObserve = await call({ action: 'open', url, newTab: true, observe: false });
  // observe:false means the page is not read at all; the answer says so
  // explicitly instead of leaving the field out.
  check('open_can_skip_the_attached_observation',
    !noObserve.isError && noObserve.structured && noObserve.structured.observation === null
      && noObserve.structured.observationSkipped === true && !/"controls"/.test(noObserve.serialized),
    JSON.stringify({ isError: noObserve.isError, error: noObserve.error, observation: noObserve.structured?.observation ?? null, skipped: noObserve.structured?.observationSkipped ?? null }));

  const invalid = [
    [{ action: 'screenshot', maxDimension: 100 }, /maxDimension/],
    [{ action: 'screenshot', maxDimension: 5000 }, /maxDimension/],
    [{ action: 'screenshot', maxDimension: 1280.5 }, /maxDimension/],
    // The schema already bounds the format; the host keeps the same bound for
    // direct callers, so either refusal is correct here.
    [{ action: 'screenshot', format: 'gif' }, /format/, true],
    [{ action: 'screenshot', quality: 5 }, /quality/],
    [{ action: 'screenshot', quality: 99 }, /quality/],
    [{ action: 'screenshot', raw: true, maxDimension: 800 }, /raw/],
    [{ action: 'screenshot', raw: true, format: 'jpeg' }, /raw/],
    [{ action: 'screenshot', format: 'png', quality: 70 }, /quality/],
    [{ action: 'screenshot', saveTo: path.join(runDir, 'x.png'), format: 'jpeg' }, /saveTo/],
    [{ action: 'screenshot', saveTo: path.join(runDir, 'x.jpg') }, /png/],
    [{ action: 'screenshot', fullPage: true, maxDimension: 800 }, /fullPage/],
    [{ action: 'screenshot', fullPage: true, raw: true }, /fullPage/],
    [{ action: 'snapshot', raw: true }, /screenshot/],
    [{ action: 'open', url, newTab: true, raw: true }, /screenshot/],
    [{ action: 'snapshot', observe: false }, /open/],
  ];
  for (const [args, pattern, schemaMayRefuse = false] of invalid) {
    const reply = await call(args);
    // The schema accepts these keys; the host must refuse them with its own
    // bounded rule, not with an unknown-key error.
    check(`invalid_input_is_refused_${report.checks.length}`,
      reply.isError === true && pattern.test(reply.error ?? '') && (schemaMayRefuse || !/Input validation error/.test(reply.error ?? '')),
      JSON.stringify({ args, error: reply.error }));
  }

  if (evidenceDir) {
    await fs.mkdir(evidenceDir, { recursive: true });
    for (const [name, item] of [['viewport', viewport], ['element', element], ['big', big], ['wide', wide]]) {
      const base64 = item.reply.image?.data;
      if (base64) await fs.writeFile(path.join(evidenceDir, `${name}.${item.meta.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`), Buffer.from(base64, 'base64'));
    }
    await fs.writeFile(path.join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2));
  }
  report.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  const failed = report.checks.filter(item => !item.pass);
  if (failed.length) {
    console.error(`\n${failed.length}/${report.checks.length} 项失败：${failed.map(item => item.name).join('、')}`);
    process.exitCode = 1;
  } else console.log(`\n全部 ${report.checks.length} 项通过；报告 ${path.join(runDir, 'report.json')}`);
} finally {
  await mcp?.client.close().catch(() => {});
  await context?.close().catch(() => {});
  await broker?.close().catch(() => {});
  server.close();
  if (!process.env.MORI_KEEP_RUN_DIR) await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
}
