import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { clipboardBackend, readClipboard, writeClipboard } from '../lib/clipboard.mjs';
import { ROOT } from '../lib/paths.mjs';

// Fake tools are Node scripts with an absolute shebang: the test PATH is
// deliberately minimal, so nothing else may be resolved from it.
async function toolDir(build) {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'emao-clipboard-')), 'bin');
  await fs.mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(build)) {
    const file = path.join(dir, name);
    await fs.writeFile(file, `#!${process.execPath}\n${body}`);
    await fs.chmod(file, 0o755);
  }
  return { dir, env: { PATH: dir } };
}

// Mirrors the real xclip: a write forks a selection owner that would hold a
// pipe open if the caller left stdout attached.
const xclipScript = file => `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const file = ${JSON.stringify(file)};
if (process.argv[4] === '-i') {
  const chunks = [];
  process.stdin.on('data', chunk => chunks.push(chunk));
  process.stdin.on('end', () => {
    fs.writeFileSync(file, Buffer.concat(chunks));
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'],
      { stdio: ['ignore', 'inherit', 'inherit'], detached: true }).unref();
    process.exit(0);
  });
} else if (process.argv[4] === '-o') {
  process.stdout.write(fs.readFileSync(file));
} else {
  process.exit(1);
}
`;

function nativeHost(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'native-host.mjs')], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = Buffer.alloc(0);
  const replies = [];
  child.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const size = buffer.readUInt32LE(0);
      if (buffer.length < size + 4) return;
      replies.push(JSON.parse(buffer.subarray(4, size + 4).toString('utf8')));
      buffer = buffer.subarray(size + 4);
    }
  });
  const send = message => {
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    child.stdin.write(Buffer.concat([header, body]));
  };
  return { child, replies, send };
}

test('windows keeps the PowerShell clipboard contract', () => {
  const backend = clipboardBackend({ PATH: '' }, 'win32');
  assert.equal(backend.kind, 'windows');
  assert.equal(backend.read.command, 'powershell.exe');
  assert.match(backend.read.args.at(-1), /Get-Clipboard -Raw/);
  assert.equal(backend.write.command, 'powershell.exe');
  assert.match(backend.write.args.at(-1), /Set-Clipboard -Value/);
  assert.deepEqual(backend.read.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
});

test('linux picks wayland, xclip or xsel and reports when none exists', async () => {
  const wayland = await toolDir({ 'wl-copy': 'exit 0', 'wl-paste': 'exit 0' });
  const partial = await toolDir({ 'wl-copy': 'exit 0' });
  const xclip = await toolDir({ xclip: 'exit 0' });
  const xsel = await toolDir({ xsel: 'exit 0' });

  assert.equal(clipboardBackend({ ...wayland.env, WAYLAND_DISPLAY: 'wayland-0' }, 'linux').kind, 'wayland');
  assert.equal(clipboardBackend({ ...xclip.env, WAYLAND_DISPLAY: '' }, 'linux').kind, 'xclip');
  assert.equal(clipboardBackend({ ...xsel.env }, 'linux').kind, 'xsel');
  assert.equal(clipboardBackend({ PATH: '' }, 'linux'), null);
  // A Wayland session missing wl-paste must fall back to the X11 helpers.
  assert.equal(clipboardBackend({ ...partial.env, WAYLAND_DISPLAY: 'wayland-0', PATH: [partial.dir, xclip.dir].join(path.delimiter) }, 'linux').kind, 'xclip');
  assert.equal(clipboardBackend({ ...xsel.env, PATH: [xclip.dir, xsel.dir].join(path.delimiter) }, 'linux').kind, 'xclip');
});

test('linux clipboard round-trips unicode, newlines and empty text through xclip', async t => {
  if (process.platform !== 'linux') return t.skip('Linux clipboard backend');
  const store = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'emao-clip-')), 'clipboard.txt');
  await fs.writeFile(store, '');
  const { dir } = await toolDir({ xclip: xclipScript(store) });
  for (const text of ['hello 中文 🦊', 'a\nb', '', 'trailing\n', '\nleading', 'a\tb\u0000c']) {
    const started = Date.now();
    assert.equal(writeClipboard(text, { PATH: dir }, 'linux'), text.length);
    assert.ok(Date.now() - started < 5000, 'write must not wait for the forked selection owner');
    assert.equal(readClipboard({ PATH: dir }, 'linux'), text);
  }
});

test('linux clipboard surfaces a clear error when no tool is installed', () => {
  assert.throws(() => readClipboard({ PATH: '' }, 'linux'), /未找到可用的系统剪贴板工具/);
  assert.throws(() => writeClipboard('x', { PATH: '' }, 'linux'), /未找到可用的系统剪贴板工具/);
});

test('native host answers clipboard actions over the stdio protocol', async t => {
  if (process.platform !== 'linux') return t.skip('Linux clipboard backend');
  const store = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'emao-host-clip-')), 'clipboard.txt');
  await fs.writeFile(store, '');
  const { dir } = await toolDir({ xclip: xclipScript(store) });
  const host = nativeHost({ PATH: dir });
  try {
    host.send({ action: 'clipboard_write', text: 'hello 中文 🦊\nline2' });
    host.send({ action: 'clipboard_read' });
    await new Promise(resolve => {
      const started = Date.now();
      const poll = () => {
        if (host.replies.length === 2) resolve();
        else if (Date.now() - started > 15000) resolve();
        else setTimeout(poll, 10);
      };
      poll();
    });
    assert.deepEqual(host.replies, [
      { ok: true, characters: 'hello 中文 🦊\nline2'.length },
      { ok: true, text: 'hello 中文 🦊\nline2' },
    ]);
  } finally {
    host.child.kill();
  }
});
