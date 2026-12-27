// Optional offline end-to-end test with Pi CLI 1.12.0. Only a fixed loopback
// protocol responder sees the requests. Do not load the user's Pi configuration.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT } from '../lib/paths.mjs';
import { createLatencyHarness } from './latency-harness.mjs';

const cli = process.argv[2];
assert.ok(cli && path.isAbsolute(cli), 'Pass the absolute path to Pi dist/bundle/cli.js');
const guide = await readFile(path.join(ROOT, 'lib/browser-use/guide.md'), 'utf8');
const escaped = JSON.stringify(guide).slice(1, -1);
const dir = await mkdtemp(path.join(tmpdir(), 'mori-pi-'));
const project = path.join(dir, 'project');
const config = path.join(dir, 'pi');
const save = (file, data) => writeFile(path.join(config, file), JSON.stringify(data));
const env = {
  HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PATH: path.dirname(process.execPath),
  TMP: dir, TEMP: dir, TMPDIR: dir, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: config
};
if (process.platform === 'win32') Object.assign(env, {
  SystemRoot: process.env.SystemRoot, windir: process.env.SystemRoot, ComSpec: process.env.ComSpec
});

async function probe(mode, h) {
  const direct = mode.endsWith('direct');
  const prefix = 'mcp__mori__';
  const code = 'return await (await browser.page()).getByRole("status").innerText()';
  const calls = [];
  if (!direct) calls.push(['codemode', { code: 'return await api("mori")' }]);
  function call(name, args, field = '') {
    const tool = prefix + name;
    calls.push(direct ? [tool, args] : ['codemode', {
      code: 'return (await tools.' + tool + '(' + JSON.stringify(args) + ')).structuredContent' + field
    }]);
  }
  const cold = mode.startsWith('cold');
  const partial = mode === 'partial-codemode';
  if (!cold) call('observe', { url: h.url }, partial ? '.value' : '');
  if (partial) call('observe', { guide: true });
  call('execute', { operationId: 'first', code, ...(cold && { url: h.url }) });
  call('observe', { guide: true });
  let index = 0, failure;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      let raw = '';
      for await (const data of req) raw += data;
      const { model, messages, tools } = JSON.parse(raw);
      assert.equal(model, 'offline');
      const results = messages.filter(m => m.role === 'tool');
      const latest = results.at(-1)?.content ?? '';
      const value = Array.isArray(latest) ? latest.map(b => b.text).join('\n') : latest;
      const complete = value.includes(guide) || value.includes(escaped);
      const beforeExecute = index === calls.length - 2;
      const afterExecute = index === calls.length - 1;
      const final = index === calls.length;
      assert.equal(complete, final || (beforeExecute && !cold) || (afterExecute && cold && direct));
      assert.equal(value.split('End of Mori Browser Programs').length - 1, Number(complete));
      if (beforeExecute) {
        assert.ok(raw.includes('One execute per subgoal'));
        assert.ok(!raw.includes('planRead'));
        if (!cold && !partial) assert.ok(value.includes('Local status'));
      }
      if (afterExecute) assert.ok(value.includes('read-back'));
      console.log(mode, index + 1, 'bytes', Buffer.byteLength(value), 'complete', complete);
      const next = calls[index++];
      let delta = { role: 'assistant', content: 'done' };
      if (next) {
        const [name, args] = next;
        assert.ok(tools.some(t => t.function.name === name));
        delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + index, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] };
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [chunk, reason] of [[delta, null], [{}, next ? 'tool_calls' : 'stop']]) {
        const data = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model,
          choices: [{ index: 0, delta: chunk, finish_reason: reason }] };
        res.write('data: ' + JSON.stringify(data) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await save('models.json', { providers: { fixture: {
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', api: 'openai-completions',
      apiKey: 'offline', models: [{ id: 'offline', name: 'Local protocol' }]
    } } });
    await save('mcp.json', { mcpServers: { mori: {
      command: process.execPath, args: [path.join(ROOT, 'bin/mcp-server.mjs'), '--state-dir', h.stateDir],
      ...(direct && { exposure: 'direct' })
    } } });
    const child = spawn(process.execPath, [cli, '--offline', '--no-session', '--no-skills', '--no-context-files',
      '--no-prompt-templates', '--no-themes', '--no-builtin-tools', '--model', 'fixture/offline',
      '-p', 'Read the visible status on ' + h.url],
    { cwd: project, env, windowsHide: true, timeout: 45000, stdio: 'ignore' });
    const [exit] = await once(child, 'exit');
    if (failure) throw failure;
    assert.equal(exit, 0);
    assert.equal(index, calls.length + 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

let h;
try {
  await mkdir(project);
  await mkdir(config);
  await save('settings.json', { compaction: { enabled: false }, retry: { enabled: false } });
  h = await createLatencyHarness({ name: 'pi-guidance', headless: true, warmSessions: false,
    html: '<!doctype html><title>Local status</title><output role="status">read-back</output>' });
  for (const mode of ['direct', 'codemode', 'partial-codemode', 'cold-direct', 'cold-codemode']) await probe(mode, h);
} finally {
  await h?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}
