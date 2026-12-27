import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from './latency-harness.mjs';

export function browserUseCalls(h, entry, sidebar, peer) {
  let turn = 0;
  let conversationId, calls = 0;
  async function call(action, args) {
    calls++;
    const start = performance.now();
    let tools, result;
    if (sidebar) {
      const id = 'browser-use-' + ++turn;
      const text = JSON.stringify({ id, request: { action, ...args } });
      await sidebar.evaluate(`(() => {
        const input = document.querySelector('#input');
        input.value = ${JSON.stringify(text)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await until(() => sidebar.evaluate('!document.querySelector("#send").disabled'), 'send enabled');
      await sidebar.evaluate('document.querySelector("#send").click()');
      const file = path.join(h.stateDir, 'fixture-results', id + '.json');
      const report = await until(() => readFile(file, 'utf8').then(JSON.parse).catch(() => null), 'native sidebar reply');
      await until(() => sidebar.evaluate('!document.querySelector("#send").classList.contains("is-running")'), 'idle');
      tools = JSON.parse(report.schemaWire).result.tools;
      if (conversationId) assert.equal(report.conversationId, conversationId);
      conversationId = report.conversationId;
      if (report.error) throw Error(report.error);
      result = report.results[0];
    } else {
      tools = (await peer.client.listTools()).tools;
      const reply = await peer.client.callTool({ name: action, arguments: args });
      if (!reply.structuredContent) throw Error(reply.content[0].text);
      result = reply.structuredContent;
    }
    assert.deepEqual(tools.map(tool => tool.name), ['observe', 'execute']);
    assert.match(tools[1].description, /One execute per subgoal/);
    assert.match(tools[1].description, /selectOption\(\{label:/);
    assert.match(tools[1].description, /hasNotText/);
    assert.ok(!JSON.stringify(result).includes('private-fixture-42'));
    console.log(entry, action, Math.round(performance.now() - start), 'ms', result.status ?? 'read', result.ops ?? 0, result.code ?? result.failure?.code ?? 'ok');
    return result;
  }
  return { call, get conversationId() { return conversationId; }, get calls() { return calls; } };
}
