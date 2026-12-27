// The local trial entry must always be able to leave.
//
//   node tests/trial-exit.mjs
//
// Covers the two scenarios that need no browser: a failed run and a cancelled
// run. Both must close the page server, a local service the run started, and
// exit on their own with a meaningful code. The browser is never killed and no
// leak is hidden behind a hard exit; a successful run is covered by
// tests/local-actions.mjs, which has a real browser connected.

import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../lib/paths.mjs';
import { healthy } from '../lib/client.mjs';

const trial = path.join(ROOT, 'scripts', 'trial.mjs');
const report = { startedAt: new Date().toISOString(), checks: [] };
const check = (name, condition, detail) => { assert.ok(condition, detail ? `${name}: ${detail}` : name); report.checks.push({ name, pass: true }); console.log(`PASS ${name}`); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const portOpen = port => new Promise(resolve => {
  const socket = net.connect({ host: '127.0.0.1', port });
  const done = value => { socket.destroy(); resolve(value); };
  socket.once('connect', () => done(true));
  socket.once('error', () => done(false));
  setTimeout(() => done(false), 2000);
});

// Windows cannot deliver a real console Ctrl+C to a piped child, so the cancel
// case runs the trial in-process and raises the signal its handler listens for.
function cancelWrapper(args) {
  return [
    `process.argv = [process.argv[0], ${JSON.stringify(trial)}, ...${JSON.stringify(args)}];`,
    'process.stdin.on("data", () => { process.stdin.destroy(); process.emit("SIGINT"); });',
    'process.stdin.unref?.();',
    `await import(${JSON.stringify(pathToFileURL(trial).href)});`,
  ].join('\n');
}

async function runTrial(args, { wrapper = false, signalOnPageLine = false } = {}) {
  const command = wrapper ? ['--input-type=module', '-e', cancelWrapper(args)] : [trial, ...args];
  const child = spawn(process.execPath, command, { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  let port = null;
  let signalled = false;
  child.stdout.on('data', chunk => {
    output += String(chunk);
    const match = output.match(/页面：http:\/\/127\.0\.0\.1:(\d+)\//);
    if (match) port = Number(match[1]);
    if (signalOnPageLine && !signalled && port !== null) { signalled = true; child.stdin.write('cancel\n'); child.stdin.end(); }
  });
  child.stderr.on('data', chunk => { output += String(chunk); });
  const started = Date.now();
  const code = await new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout'); }, 90000);
    child.on('exit', value => { clearTimeout(timer); resolve(value); });
    child.on('error', () => { clearTimeout(timer); resolve('spawn-error'); });
  });
  child.stdin.destroy();
  return { code, output, port, ms: Date.now() - started };
}

const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mori-trial-exit-'));
try {
  // --- a failed run cleans up and exits non-zero ---------------------------
  const failedState = path.join(runDir, 'failed');
  await fs.mkdir(failedState, { recursive: true });
  const failed = await runTrial(['--run', '--state-dir', failedState]);
  report.failed = { code: failed.code, ms: failed.ms, output: failed.output.slice(-400) };
  check('a_failed_run_exits_by_itself_with_a_nonzero_code',
    failed.code === 1 && /没有浏览器连接/.test(failed.output) && /已关闭本次启动的本机服务/.test(failed.output) && failed.ms < 60000,
    JSON.stringify(report.failed));
  check('a_failed_run_releases_its_page_server_and_its_service',
    failed.port !== null && (await portOpen(failed.port)) === false && (await healthy(failedState)) === null,
    JSON.stringify({ port: failed.port, open: failed.port === null ? null : await portOpen(failed.port), service: await healthy(failedState) }));

  // --- a cancelled run cleans up and exits 130 -----------------------------
  const cancelledState = path.join(runDir, 'cancelled');
  await fs.mkdir(cancelledState, { recursive: true });
  const cancelled = await runTrial(['--serve-only', '--state-dir', cancelledState], { wrapper: true, signalOnPageLine: true });
  report.cancelled = { code: cancelled.code, ms: cancelled.ms, output: cancelled.output.slice(-400) };
  check('a_cancelled_run_exits_by_itself_with_the_cancel_code',
    cancelled.code === 130 && cancelled.ms < 30000 && /Mori 本地试跑入口/.test(cancelled.output),
    JSON.stringify(report.cancelled));
  check('a_cancelled_run_releases_its_page_server',
    cancelled.port !== null && (await portOpen(cancelled.port)) === false,
    JSON.stringify({ port: cancelled.port, open: cancelled.port === null ? null : await portOpen(cancelled.port) }));

  report.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n全部 ${report.checks.length} 项通过；报告 ${path.join(runDir, 'report.json')}`);
} finally {
  await sleep(50);
  await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
}
