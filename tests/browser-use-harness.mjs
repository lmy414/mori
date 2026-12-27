import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from './latency-harness.mjs';

export function browserUseCalls(h, entry, sidebar, peer) {
  let turn = 0;
  let conversationId, calls = 0, latest;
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
      latest = report;
      tools = JSON.parse(report.schemaWire).result.tools;
      assert.match(report.instructions, /observe.*guide/);
      if (conversationId) assert.equal(report.conversationId, conversationId);
      conversationId = report.conversationId;
      if (report.error) throw Error(report.error);
      assert.ok(report.replyId);
      // Idle and the ACP reply can both precede the next animation frame.
      // Verify actual Markdown content in the newest agent message.
      const displayed = await until(() => sidebar.evaluate(`(async () => {
        if (document.hidden) return null;
        await new Promise(requestAnimationFrame);
        const last = [...document.querySelectorAll('#messages .tx-agent')].at(-1);
        const answer = last?.querySelector('strong');
        if (!answer || !answer.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
        const rect = answer.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight ||
            rect.right <= 0 || rect.left >= innerWidth) return null;
        return answer.innerText === ${JSON.stringify(report.replyId)} ? answer.innerText : null;
      })()`), 'visible agent reply in the native sidebar', 5000);
      assert.equal(displayed, report.replyId);
      result = report.results[0];
      assert.equal(report.calls[0].isError, result.ok === false);
    } else {
      tools = (await peer.client.listTools()).tools;
      const reply = await peer.client.callTool({ name: action, arguments: args });
      if (!reply.structuredContent) throw Error(reply.content[0].text);
      result = reply.structuredContent;
      assert.equal(!!reply.isError, result.ok === false);
      assert.deepEqual(JSON.parse(reply.content[0].text), result);
      assert.match(peer.client.getInstructions(), /observe.*guide/);
    }
    assert.deepEqual(tools.map(tool => tool.name), ['observe', 'execute']);
    assert.match(tools[1].description, /One execute per subgoal/);
    assert.match(tools[1].description, /selectOption\(\{label:/);
    assert.match(tools[0].description, /statusTruncated.*choicesTruncated/);
    assert.match(tools[1].description, /hasNotText:exactOldRegex/);
    assert.match(tools[1].description, /updated is not completion/);
    assert.ok(!JSON.stringify(result).includes('private-fixture-42'));
    console.log(entry, action, Math.round(performance.now() - start), 'ms', result.status ?? 'read', result.ops ?? 0, result.code ?? result.failure?.code ?? 'ok');
    return result;
  }
  return { call, get latest() { return latest; }, get conversationId() { return conversationId; }, get calls() { return calls; } };
}
