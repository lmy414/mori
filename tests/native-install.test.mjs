import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import {
  CHROMIUM_BROWSERS, HOST_NAME, browserTargets, chromiumManifest, extensionId,
  firefoxManifest, installNative, launcherScript,
} from '../scripts/install-native.mjs';
import sourceManifest from '../adapters/chromium/extension/manifest.json' with { type: 'json' };

const KNOWN_EXTENSION_ID = 'pkhodjmedfmfjfjfadlkmioeblamnacm';

async function makeRoot() {
  const root = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'emao-native-')), 'root');
  await fs.mkdir(path.join(root, 'bin'), { recursive: true });
  await fs.mkdir(path.join(root, 'adapters', 'chromium', 'extension'), { recursive: true });
  await fs.writeFile(path.join(root, 'bin', 'native-host.mjs'), '// stub host\n');
  await fs.writeFile(path.join(root, 'adapters', 'chromium', 'extension', 'manifest.json'),
    `${JSON.stringify({ key: sourceManifest.key }, null, 2)}\n`);
  return root;
}

const homeOf = async (...directories) => {
  const homedir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'emao-home-')), 'home');
  for (const directory of directories) await fs.mkdir(path.join(homedir, directory), { recursive: true });
  return homedir;
};

test('extension id is derived from the fixed Chromium public key', () => {
  assert.equal(extensionId(sourceManifest), KNOWN_EXTENSION_ID);
  assert.match(KNOWN_EXTENSION_ID, /^[a-p]{32}$/);
  assert.throws(() => extensionId({}), /missing its public key/);
});

test('launcher and manifest builders use the derived identity', () => {
  const script = launcherScript('/usr/bin/node', '/srv/mori/bin/native-host.mjs');
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.ok(script.includes("exec '/usr/bin/node' '/srv/mori/bin/native-host.mjs'"));
  const chromium = chromiumManifest({ extensionId: KNOWN_EXTENSION_ID, launcher: '/tmp/host' });
  assert.equal(chromium.name, HOST_NAME);
  assert.equal(chromium.type, 'stdio');
  assert.deepEqual(chromium.allowed_origins, [`chrome-extension://${KNOWN_EXTENSION_ID}/`]);
  assert.deepEqual(firefoxManifest({ launcher: '/tmp/host' }).allowed_extensions, ['browser@emaostudio.dev']);
});

test('installNative registers only browsers present in the user profile', async () => {
  const root = await makeRoot();
  const homedir = await homeOf('.config/microsoft-edge', '.mozilla');
  const report = await installNative({ root, homedir, env: { PATH: '' } });
  assert.equal(report.extensionId, KNOWN_EXTENSION_ID);
  assert.deepEqual(report.targets, ['microsoft-edge', 'mozilla']);

  const launcher = path.join(root, '.state', 'native', 'emao-browser-host');
  assert.equal(existsSync(launcher), true);
  // POSIX mode bits are only meaningful on POSIX; Windows chmod only tracks
  // the read/write/execute flag and reports a different mask.
  if (process.platform === 'linux') assert.equal((await fs.stat(launcher)).mode & 0o777, 0o755);
  assert.ok((await fs.readFile(launcher, 'utf8')).includes(`${path.join(root, 'bin')}/native-host.mjs`));

  for (const [directory, expected] of [
    ['.config/microsoft-edge/NativeMessagingHosts', chromiumManifest({ extensionId: KNOWN_EXTENSION_ID, launcher })],
    ['.mozilla/native-messaging-hosts', firefoxManifest({ launcher })],
  ]) {
    const manifest = JSON.parse(await fs.readFile(path.join(homedir, directory, `${HOST_NAME}.json`), 'utf8'));
    assert.deepEqual(manifest, expected);
  }
  for (const browser of CHROMIUM_BROWSERS) {
    if (browser.id === 'microsoft-edge') continue;
    assert.equal(existsSync(path.join(homedir, '.config', browser.configDir)), false, browser.id);
  }
  const runtime = JSON.parse(await fs.readFile(path.join(root, '.state', 'runtime.json'), 'utf8'));
  assert.equal(runtime.node, process.execPath);
});

test('installNative is idempotent and keeps explicit runtime paths', async () => {
  const root = await makeRoot();
  const homedir = await homeOf('.config/google-chrome', '.config/chromium');
  const firefox = path.join(root, 'firefox');
  const python = path.join(root, 'python3');
  await fs.writeFile(firefox, '#!/bin/sh\n');
  await fs.writeFile(python, '#!/bin/sh\n');
  const first = await installNative({ root, homedir, env: { PATH: '' } });
  const manifestText = await fs.readFile(path.join(homedir, '.config/google-chrome/NativeMessagingHosts', `${HOST_NAME}.json`), 'utf8');
  assert.deepEqual(first.targets, ['google-chrome', 'chromium']);
  const second = await installNative({ root, homedir, env: { PATH: '' }, firefox, python });
  assert.equal(manifestText, await fs.readFile(path.join(homedir, '.config/google-chrome/NativeMessagingHosts', `${HOST_NAME}.json`), 'utf8'));
  // An explicit Firefox path registers Firefox even without a ~/.mozilla profile.
  assert.deepEqual([...second.targets].sort(), ['chromium', 'google-chrome', 'mozilla']);
  assert.equal(existsSync(path.join(homedir, '.mozilla/native-messaging-hosts', `${HOST_NAME}.json`)), true);
  const third = await installNative({ root, homedir, env: { PATH: '' } });
  assert.deepEqual(third.targets.sort(), ['chromium', 'google-chrome', 'mozilla']);
  const runtime = JSON.parse(await fs.readFile(path.join(root, '.state', 'runtime.json'), 'utf8'));
  assert.equal(runtime.node, process.execPath);
  assert.equal(runtime.python, python);
  assert.equal(runtime.firefox, firefox);

  // --node pins the interpreter baked into the generated launcher.
  const node = path.join(root, 'node');
  await fs.writeFile(node, '#!/bin/sh\n');
  const fourth = await installNative({ root, homedir, env: { PATH: '' }, firefox, python, node });
  assert.equal(fourth.launcher, path.join(root, '.state', 'native', 'emao-browser-host'));
  assert.ok((await fs.readFile(fourth.launcher, 'utf8')).includes(`exec '${node}'`));
  assert.equal(JSON.parse(await fs.readFile(path.join(root, '.state', 'runtime.json'), 'utf8')).node, node);
});

test('browserTargets honours XDG_CONFIG_HOME and reports an empty profile', async () => {
  const homedir = await homeOf('.config/google-chrome');
  assert.deepEqual(browserTargets({ homedir, env: { PATH: '' } }).map(target => target.id), ['google-chrome']);
  assert.deepEqual(browserTargets({ homedir, env: { PATH: '', XDG_CONFIG_HOME: path.join(homedir, 'xdg') } }), []);
  const report = await installNative({ root: await makeRoot(), homedir: await homeOf(), env: { PATH: '' } });
  assert.deepEqual(report.targets, []);
});
