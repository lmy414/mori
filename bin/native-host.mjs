import { ensureBroker } from '../lib/client.mjs';
import { readClipboard, writeClipboard } from '../lib/clipboard.mjs';
import fs from 'node:fs/promises';
let buffer = Buffer.alloc(0);
const controller = process.env.EMAO_BROWSER_CONTROLLER;
process.stdin.on('data', async chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const size = buffer.readUInt32LE(0); if (size > 65536) return process.exit(1);
    if (buffer.length < size + 4) return;
    const data = buffer.subarray(4, size + 4); buffer = buffer.subarray(size + 4);
    let result;
    try {
      const m = JSON.parse(data.toString('utf8'));
      if (m.action === 'endpoint' || m.action === 'connect') result = { ok: true, ...await ensureBroker() };
      else if (m.action === 'manage_agents') {
        const { manageAgents } = await import('../lib/manage-agents.mjs');
        result = await manageAgents(m);
      }
      else if (m.action === 'runtime') result = controller ? { ok: true, ...JSON.parse(await fs.readFile(controller, 'utf8')) } : { ok: false, legacy: true };
      else if (m.action === 'clipboard_read') result = { ok: true, text: readClipboard() };
      else if (m.action === 'clipboard_write') result = { ok: true, characters: writeClipboard(m.text) };
      else throw Error('未知请求');
    }
    catch (e) { result = { ok: false, error: e.message }; }
    const body = Buffer.from(JSON.stringify(result)), header = Buffer.alloc(4); header.writeUInt32LE(body.length); process.stdout.write(Buffer.concat([header, body]));
  }
});
