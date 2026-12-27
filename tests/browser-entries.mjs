// Real Edge in an isolated profile. The panel runs a deterministic ACP peer,
// which uses the MCP server injected by Mori. No model or account is involved.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createLatencyHarness, until } from './latency-harness.mjs';
import { connectMcp } from './mcp-client.mjs';

export async function checkEntries(html, exercise) {
  for (const entry of ['stdio', 'sidebar']) {
    const h = await createLatencyHarness({ name: entry, html, headless: !process.env.MORI_VISIBLE, warmSessions: false });
    let mcp;
    try {
      const panel = entry === 'sidebar' ? await h.openSidebar() : null;
      if (!panel) mcp = await connectMcp(h.stateDir);
      let index = 0;
      const call = async request => {
        const start = performance.now();
        let value, bytes, error;
        if (panel) {
          const id = 'turn-' + ++index;
          const text = JSON.stringify({ id, request });
          await panel.evaluate(`(() => {
            const input = document.querySelector('#input');
            input.value = ${JSON.stringify(text)};
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()`);
          await until(() => panel.evaluate('!document.querySelector("#send").disabled'), 'send enabled');
          await panel.evaluate('document.querySelector("#send").click()');
          const file = path.join(h.stateDir, 'fixture-results', id + '.json');
          const report = await until(() => fs.readFile(file, 'utf8').then(JSON.parse).catch(() => null), 'panel MCP result');
          await until(() => panel.evaluate('!document.querySelector("#send").classList.contains("is-running")'), 'panel idle');
          value = report.results[0];
          error = report.error;
          bytes = report.calls[0]?.bytes;
        } else {
          const result = await mcp.call(request, { timeout: 30000 });
          value = result.structuredContent;
          error = result.isError && result.content[0].text;
          bytes = Buffer.byteLength(JSON.stringify(result));
        }
        console.log(entry, request.action, value?.pageId?.split(':').at(-1) || '-', bytes, 'bytes', Math.round(performance.now() - start), 'ms', error?.split?.('：')[0] || '');
        if (error) throw Error(error);
        return value;
      };
      await exercise(h, call, entry, panel);
      console.log('PASS', entry);
    } finally {
      await mcp?.client.close();
      await h.close();
    }
  }
}
