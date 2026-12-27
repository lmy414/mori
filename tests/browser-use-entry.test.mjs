import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { connectMcp } from './mcp-client.mjs';
import { parseCall, summarizeResult } from '../adapters/shared/sidebar-transcript-tools.js';

test('the transcript identifies Mori calls without parsing guest code or exposing a confirmation', () => {
  const input = { operationId: 'query', code: 'return "emao_browser({action: 1})"', confirmId: 'private' };
  const call = parseCall(input, { name: 'mcp__emao-browser__execute' });
  assert.equal(call.action, 'execute');
  assert.deepEqual(call.params, { operationId: 'query' });
  assert.equal(parseCall(input, { name: 'unrelated__execute' }), null);
  assert.equal(parseCall({}, { title: 'Mori · Observe' }).action, 'observe');
  const status = value => summarizeResult({ action: 'execute', data: { status: value, writes: [] } });
  assert.equal(status('confirmation_required').tone, 'warn');
  assert.equal(status('unknown').tone, 'warn');
  assert.equal(status('stopped').tone, 'error');
  assert.equal(status('completed').tone, 'ok');
});

test('the default browser tool list only advertises observe and execute', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'mori-entry-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const { client } = await connectMcp(stateDir, { profile: 'programs' });
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['observe', 'execute']);
  const [observe, execute] = tools;
  assert.match(observe.description, /await page\.observe\(\)/);
  assert.match(execute.description, /One execute per subgoal/);
  assert.match(execute.description, /selectOption\(\{label:/);
  assert.match(execute.description, /hasNotText/);
  assert.match(execute.description, /feedback\.status/);
  assert.match(execute.inputSchema.properties.taskId.description, /Omit unless/);
  assert.deepEqual(execute.inputSchema.required, ['operationId']);
  for (const tool of tools) {
    const { properties } = tool.inputSchema;
    for (const key of ['action', 'plan', 'steps', 'sessionId', 'runOp', 'cdp', 'path', 'method']) {
      assert.equal(properties[key], undefined);
    }
  }
  const bad = await client.callTool({ name: 'execute', arguments: { operationId: 'fixture', code: 'return 42', path: 'x' } });
  assert.equal(bad.isError, true);
});
