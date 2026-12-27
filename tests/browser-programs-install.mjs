import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function probe() {
  const entry = import.meta.resolve('@emaostudio/browser/lib/browser-use/programs.js');
  const worker = new URL('browser-program-worker.js', entry);
  const require = createRequire(worker);
  const { createBrowserPrograms } = await import(entry);
  const variant = '@jitl/quickjs-wasmfile-release-sync';
  const wasm = require.resolve(`${variant}/wasm`);
  for (const file of [fileURLToPath(worker), wasm, require.resolve('quickjs-emscripten')]) {
    assert.ok(file.startsWith(path.join(process.cwd(), 'node_modules') + path.sep), file);
  }
  assert.equal(require(`${variant}/package.json`).version, '0.31.0');
  assert.ok(WebAssembly.validate(await readFile(wasm)));
  const notices = new URL('../../vendor/', entry);
  const { createGuideDelivery } = await import(new URL('guidance.mjs', entry));
  const { programGuide } = createGuideDelivery()('pack', { ok: true }).structuredContent;
  assert.equal(programGuide, await readFile(new URL('guide.md', entry), 'utf8'));
  assert.equal(programGuide.match(/\x60{3}js\n/g)?.length, 6);
  const license = await readFile(path.join(path.dirname(require.resolve(`${variant}/package.json`)), 'LICENSE'));
  assert.deepEqual(await readFile(new URL('quickjs-LICENSE.txt', notices)), license);
  assert.match(await readFile(new URL('minimax-code/LICENSE', notices), 'utf8'), /Copyright \(c\) 2026 MiniMax Code/);
  const source = await readFile(worker, 'utf8');
  assert.match(source, /getQuickJS\(/);
  assert.doesNotMatch(source, /browser-script-worker|runIn(New|This)?Context/);

  const exits = [];
  process.on('worker', thread => exits.push(once(thread, 'exit')));
  const programs = createBrowserPrograms();
  const calls = [];
  const result = await programs.run({
    sessionId: 'pack',
    input: { code: 'const page = await browser.page(); return (await page.title()).toUpperCase()' },
    runOp: async op => {
      calls.push(op);
      return { result: { ok: true, value: op.op === 'tabs' ? { currentTabId: 7 } : 'verified' } };
    }
  });
  assert.deepEqual(calls, [{ op: 'tabs' }, { op: 'title', tabId: 7 }]);
  assert.equal(result.programmatic.data.value, 'VERIFIED', result.text);
  const timed = await programs.run({ sessionId: 'pack', input: { code: 'while (true) {}', timeout: 1000 } });
  assert.equal(timed.programmatic.data.failure.kind, 'timeout');
  assert.equal(exits.length, 2);
  await Promise.all(exits);
  console.log('Installed Worker, QuickJS WASM, licenses, tabs/title response and timeout verified. Both Workers exited.');
}

async function install() {
  const dir = await mkdtemp(path.join(tmpdir(), 'mori-program-install-'));
  const root = fileURLToPath(new URL('../', import.meta.url));
  const run = (cwd, args) => execFileSync(process.execPath, args, {
    cwd, encoding: 'utf8', timeout: 180_000, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' }
  });
  try {
    const npm = process.env.npm_execpath;
    const [archive] = JSON.parse(run(root, [npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', dir]));
    assert.ok(archive.files.every(f => !/(^|\/)(node_modules|\.state|\.profiles|native-runtime\.json)(\/|$)/.test(f.path)));
    await writeFile(path.join(dir, 'package.json'), '{"private":true,"type":"module"}');
    run(dir, [npm, 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
      '--registry=https://registry.npmjs.org', './' + archive.filename]);
    await copyFile(fileURLToPath(import.meta.url), path.join(dir, 'probe.mjs'));
    process.stdout.write(run(dir, ['probe.mjs', '--probe']));
  } finally {
    await rm(dir, { force: true, recursive: true, maxRetries: 3 });
  }
}

if (process.argv[2] === '--probe') await probe();
else await install();
