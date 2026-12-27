// The isolated trial entry must really work on its own, and it must only ever
// reclaim what it started.
//
//   node tests/isolated-trial.mjs
//
// Everything runs headless in a private browser, a private service and a
// private state directory. A decoy state directory stands in for the daily
// service and must come out untouched. No desktop, no daily browser, no mouse.

import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../lib/paths.mjs';

const entry = path.join(ROOT, 'scripts', 'isolated-trial.mjs');
const report = { startedAt: new Date().toISOString(), checks: [] };
const check = (name, condition, detail) => { assert.ok(condition, detail ? `${name}: ${detail}` : name); report.checks.push({ name, pass: true }); console.log(`PASS ${name}`); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const tempTrialDirs = async () => (await fs.readdir(os.tmpdir()).catch(() => [])).filter(name => name.startsWith('mori-isolated-trial-'));

function runEntry(args, { env = {}, wrapper = false, signalOn = null } = {}) {
  const command = wrapper
    ? ['--input-type=module', '-e', [
      `process.argv = [process.argv[0], ${JSON.stringify(entry)}, ...${JSON.stringify(args)}];`,
      'process.stdin.on("data", () => { process.stdin.destroy(); process.emit("SIGINT"); });',
      'process.stdin.unref?.();',
      `await import(${JSON.stringify(pathToFileURL(entry).href)});`,
    ].join('\n')]
    : [entry, ...args];
  return new Promise(resolve => {
    const child = spawn(process.execPath, command, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    let signalled = false;
    const onData = chunk => {
      output += String(chunk);
      if (signalOn && !signalled && signalOn.test(output)) { signalled = true; child.stdin.write('cancel\n'); child.stdin.end(); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const started = Date.now();
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: 'timeout', output, ms: Date.now() - started }); }, 240000);
    child.on('exit', code => { clearTimeout(timer); resolve({ code, output, ms: Date.now() - started }); });
    child.on('error', error => { clearTimeout(timer); resolve({ code: 'spawn-error', output: `${output}${error.message}`, ms: Date.now() - started }); });
  });
}

const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mori-isolated-trial-test-'));
const decoyState = path.join(runDir, 'daily-state');
const decoyMarker = path.join(decoyState, 'endpoint.json');
try {
  // The decoy stands in for the daily service: an endpoint file that must not
  // be read, rewritten or removed by an isolated run.
  await fs.mkdir(decoyState, { recursive: true });
  await fs.writeFile(decoyMarker, JSON.stringify({ port: 1, token: 'decoy-not-a-real-token' }));
  const decoyBefore = await fs.readFile(decoyMarker, 'utf8');
  const before = await tempTrialDirs();

  // --- a real headless run of the local sample ------------------------------
  const success = await runEntry([], { env: { EMAO_BROWSER_STATE_DIR: decoyState } });
  report.success = { code: success.code, ms: success.ms, tail: success.output.slice(-900) };
  check('the_isolated_entry_runs_the_local_sample_headless_and_exits_zero',
    success.code === 0 && /run：completed/.test(success.output) && /result：completed，safeToContinue=true/.test(success.output)
      && /试跑完成并已核实（退出码 0）/.test(success.output),
    JSON.stringify(report.success));
  check('the_isolated_entry_never_prints_a_service_token',
    !/[0-9a-f]{64}/.test(success.output) && /令牌不显示/.test(success.output),
    JSON.stringify({ tail: success.output.slice(-400) }));
  check('the_isolated_entry_launches_without_unsafe_debug_switches',
    !/--enable-unsafe|--no-sandbox|--disable-web-security|--ignore-certificate-errors/.test(await fs.readFile(entry, 'utf8'))
      && !/enable-unsafe|no-sandbox|disable-web-security|ignore-certificate-errors/.test(success.output),
    'launch arguments');
  check('the_isolated_entry_leaves_no_temporary_run_directory',
    (await tempTrialDirs()).length === before.length,
    JSON.stringify({ before, after: await tempTrialDirs() }));
  check('the_isolated_entry_never_touches_the_daily_state_directory',
    (await fs.readFile(decoyMarker, 'utf8')) === decoyBefore
      && (await fs.readdir(decoyState)).sort().join(',') === 'endpoint.json',
    JSON.stringify(await fs.readdir(decoyState)));

  // --- a missing precondition is reported, nothing is installed -------------
  const missing = await runEntry(['--chrome', path.join(runDir, 'no-such-browser.exe')], { env: { EMAO_BROWSER_STATE_DIR: decoyState } });
  report.missing = { code: missing.code, ms: missing.ms, output: missing.output.slice(-400) };
  check('a_missing_browser_is_reported_clearly_and_nothing_is_installed',
    missing.code === 1 && /无法启动隔离试跑/.test(missing.output) && /--chrome 指定的浏览器不存在/.test(missing.output)
      && !/npm install|npm ci/.test(missing.output),
    JSON.stringify(report.missing));

  // --- an abort releases only this run's resources --------------------------
  const aborted = await runEntry([], { env: { EMAO_BROWSER_STATE_DIR: decoyState }, wrapper: true, signalOn: /隔离浏览器已连接/ });
  report.aborted = { code: aborted.code, ms: aborted.ms, tail: aborted.output.slice(-500) };
  check('an_abort_exits_with_the_cancel_code_and_says_what_it_closed',
    aborted.code === 130 && /已关闭本次启动的浏览器、本机服务和临时目录/.test(aborted.output),
    JSON.stringify(report.aborted));
  check('an_abort_leaves_no_temporary_run_directory_and_no_daily_state_change',
    (await tempTrialDirs()).length === before.length && (await fs.readFile(decoyMarker, 'utf8')) === decoyBefore,
    JSON.stringify({ after: await tempTrialDirs() }));

  // --- the manual mode stays open and explains the tiers, stop and resume ---
  const watched = await runEntry(['--watch', '--headless', '--manual'], {
    env: { EMAO_BROWSER_STATE_DIR: decoyState }, wrapper: true, signalOn: /手动观看与操作/,
  });
  report.watched = { code: watched.code, ms: watched.ms, tail: watched.output.slice(-900) };
  check('the_manual_mode_opens_the_sample_page_explains_the_tiers_and_stays_open',
    watched.code === 130 && /样例页面：http:\/\/127\.0\.0\.1:\d+\//.test(watched.output)
      && /三档轨迹/.test(watched.output) && /红色停止键/.test(watched.output) && /恢复网页操作/.test(watched.output)
      && /Ctrl\+C/.test(watched.output) && !/运行本机样例/.test(watched.output),
    JSON.stringify(report.watched));

  // --- a preset tier only ever lands in the private profile -----------------
  const tiered = await runEntry(['--tier', 'off'], { env: { EMAO_BROWSER_STATE_DIR: decoyState } });
  report.tiered = { code: tiered.code, ms: tiered.ms, tail: tiered.output.slice(-400) };
  check('a_preset_tier_is_applied_and_the_sample_still_completes',
    tiered.code === 0 && /轨迹档位：off/.test(tiered.output) && /run：completed/.test(tiered.output)
      && (await fs.readFile(decoyMarker, 'utf8')) === decoyBefore,
    JSON.stringify(report.tiered));

  report.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n全部 ${report.checks.length} 项通过；报告 ${path.join(runDir, 'report.json')}`);
} finally {
  await sleep(50);
  await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
}
