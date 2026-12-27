// Deterministic ACP peer for isolated latency experiments. It creates the
// injected real Mori MCP connection during session/new, then executes only the
// caller's explicitly described fixture actions. No provider or account.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const now = () => performance.timeOrigin + performance.now();
const sessions = new Map();
const modelOption = { id: 'model', category: 'model', name: 'Fixture', type: 'select', currentValue: 'fixture', options: [{ value: 'fixture', name: 'Fixture' }] };

async function newSession(params) {
  const server = params.mcpServers.find(server => server.name === 'emao-browser');
  assert.ok(server);
  const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
  assert.ok(env.EMAO_AGENT_SESSION_ID && env.EMAO_BROWSER_STATE_DIR);
  const transport = new StdioClientTransport({ command: server.command, args: process.env.MORI_VERBOSE_MCP ? [process.env.MORI_VERBOSE_MCP] : server.args,
    env: { ...process.env, ...env, ...(!process.env.MORI_FIXTURE_PROGRAMS && { MORI_BROWSER_TOOLS: 'legacy' }) } });
  const client = new Client({ name: 'Mori latency fixture', version: '1' });
  const createdAt = now();
  try {
    await client.connect(transport);
    let wire;
    const onMessage = transport.onmessage;
    transport.onmessage = message => {
      if (Array.isArray(message.result?.tools)) wire = JSON.stringify(message);
      onMessage?.(message);
    };
    const start = performance.now();
    const tools = await client.listTools();
    const listRpcMs = performance.now() - start;
    assert.ok(wire, 'actual tools/list response was observed');
    const sessionId = params.sessionId ?? randomUUID();
    sessions.set(sessionId, { client, transport, env, wire, schema: { listRpcMs, toolsListBytes: Buffer.byteLength(wire) + 1,
      inputSchemaBytes: Buffer.byteLength(JSON.stringify(tools.tools[0].inputSchema)) }, createdAt, readyAt: now() });
    return { sessionId, configOptions: [modelOption] };
  } catch (error) { await client.close().catch(() => {}); throw error; }
}

async function executePlan(sessionId, params) {
  const session = sessions.get(sessionId);
  assert.ok(session && !session.controller);
  const block = params.prompt.find(block => block.type === 'text' && !block.annotations?.audience?.includes('assistant'));
  const plan = JSON.parse(block.text);
  assert.match(plan.id, /^[A-Za-z0-9_-]+$/);
  const controller = session.controller = new AbortController();
  const report = { id: plan.id, pid: process.pid, mcpPid: session.transport.pid, nativeId: sessionId,
    conversationId: session.env.EMAO_AGENT_SESSION_ID, createdAt: session.createdAt, readyAt: session.readyAt, schema: session.schema, schemaWire: session.wire,
    start: now(), calls: [], results: [] };
  if (process.env.MORI_FIXTURE_PROGRAMS) {
    report.instructions = session.client.getInstructions();
    report.shared = params.prompt.filter(b => b.annotations?.audience?.includes('assistant')).map(b => ({
      routable: !!b._meta?.pageId || /"(?:pageId|browserId|ref)":/.test(b.text),
      preview: b.text?.includes('"source":"shared-preview"') === true
    }));
  }
  let scope;
  async function call(args) {
    controller.signal.throwIfAborted();
    const record = { action: args.action, operations: args.operations?.map(op => op.action), start: now() };
    report.calls.push(record);
    const toolCallId = `${plan.id}-${report.calls.length}`;
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: args.action, status: 'in_progress', kind: 'execute' } } });
    try {
      const { action, ...input } = args;
      const call = process.env.MORI_FIXTURE_PROGRAMS ? { name: action, arguments: input } : { name: 'emao_browser', arguments: args };
      const result = await session.client.callTool(call, undefined, { signal: controller.signal, timeout: 90000 });
      record.isError = !!result.isError;
      record.bytes = Buffer.byteLength(JSON.stringify(result));
      const value = result.structuredContent;
      if (result.isError && !(process.env.MORI_FIXTURE_PROGRAMS && value?.ok === false)) throw Error(result.content[0].text);
      if (process.env.MORI_FIXTURE_PROGRAMS) {
        assert.equal(!!result.isError, value.ok === false);
        assert.deepEqual(JSON.parse(result.content[0].text), value);
        record.contentBytes = Buffer.byteLength(result.content[0].text);
      }
      Object.assign(record, { status: value.status, completed: value.completed?.length, stop: value.stopped, pageId: value.pageId });
      return value;
    } catch (error) { record.error = error.message; throw error; }
    finally {
      record.end = now();
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: record.error ? 'failed' : 'completed' } } });
    }
  }
  try {
    // One unmodified tool request per panel turn. Do not preselect a page.
    if (plan.request) {
      report.results.push(await call(plan.request));
      return { stopReason: 'end_turn' };
    }
    if (plan.discovery) {
      const inventory = await call({ action: 'browsers' });
      assert.equal(inventory.browsers.length, 1);
      const browserId = inventory.browsers[0].id;
      const list = await call({ action: 'list_pages', browserId });
      const page = list.pages.find(page => page.id === list.activePageId);
      scope = { browserId, pageId: page.id, revision: page.revision };
    }
    const snapshot = await call({ action: 'snapshot', compact: true, ...scope });
    scope = { browserId: snapshot.browserId, pageId: snapshot.pageId, revision: snapshot.revision };
    if (plan.url) assert.equal(snapshot.url, plan.url);
    const resolve = operation => {
      const { targetName, ...rest } = operation;
      if (!targetName) return rest;
      const matches = snapshot.controls.filter(control => control.name === targetName);
      assert.equal(matches.length, 1, targetName);
      return { ...rest, ref: matches[0].ref };
    };
    for (const segment of plan.segments || []) {
      const operations = segment.operations.map(resolve);
      if (segment.sequence !== false) {
        const result = await call({ action: 'sequence', ...scope, operations });
        report.results.push(result);
        if (result.status !== (segment.expected || 'completed')) break;
      } else for (const operation of operations) {
        const result = await call({ ...scope, ...operation });
        report.results.push(result);
        if (result.confirmationRequired || result.writeVerification?.matched === false) throw Error('unexpected confirmation or failed write');
      }
    }
  } catch (error) { report.error = error.message; }
  finally {
    report.end = now();
    // Generate this after the request. Neither the user's prompt nor an old
    // response can satisfy the sidebar's rendered-answer assertion.
    if (process.env.MORI_FIXTURE_PROGRAMS && !report.error) report.replyId = randomUUID();
    await fs.mkdir(path.join(session.env.EMAO_BROWSER_STATE_DIR, 'fixture-results'), { recursive: true });
    await fs.writeFile(path.join(session.env.EMAO_BROWSER_STATE_DIR, 'fixture-results', `${plan.id}.json`), JSON.stringify(report));
    session.controller = undefined;
    const text = report.error ? `Fixture stopped: ${report.error}`
      : report.replyId ? `Fixture finished. **${report.replyId}**` : 'Fixture finished.';
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  }
  return { stopReason: controller.signal.aborted ? 'cancelled' : 'end_turn' };
}

const turns = new Set();
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params = {} } = JSON.parse(line);
    const ok = result => send({ id, result });
    const fail = error => send({ id, error: { code: -32000, message: error.message } });
    try {
      if (method === 'initialize') ok({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } }, authMethods: [] });
      else if (method === 'session/new') ok(await newSession(params));
      else if (method === 'session/resume') ok(await newSession(params));
      else if (method === 'session/list') ok({ sessions: [] });
      else if (method === 'session/set_config_option') ok({ configOptions: [modelOption] });
      else if (method === 'session/prompt') {
        const turn = executePlan(params.sessionId, params).then(ok, fail);
        turns.add(turn); void turn.finally(() => turns.delete(turn));
      } else if (method === 'session/cancel') sessions.get(params.sessionId)?.controller?.abort();
      else if (id !== undefined) fail(Error(`Unsupported ${method}`));
    } catch (error) { if (id !== undefined) fail(error); }
  }
} finally {
  for (const session of sessions.values()) session.controller?.abort();
  await Promise.allSettled(turns);
  await Promise.allSettled([...sessions.values()].map(session => session.client.close()));
}
