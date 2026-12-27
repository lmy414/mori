import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import '../scripts/build-chromium-transport.mjs';

const { openChromiumTransport } = await import('../lib/browser-use/chromium-transport.mjs');
const scope = { sessionId: 's', taskId: 't', pageId: 'epoch:t5', tabId: 5, revision: 1 };
const extensionId = 'a'.repeat(32);
function peer() {
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1, origin: 'chrome-extension://' + extensionId, frames: [],
    send(data) {
      const frame = JSON.parse(data);
      this.frames.push(frame);
      if (frame.kind === 'open') queueMicrotask(() => this.reply(frame, { frames: [] }));
    },
    reply(frame, result) {
      this.emit('message', JSON.stringify({ type: 'core', channel: frame.channel, id: frame.id, result }));
    }
  });
  return { ws, adapter: 'chromium', state: { extensionId, features: { browserTransport: 1 } } };
}

test('a private transport requires a compatible extension connection and a complete task binding', async () => {
  for (const adapter of ['firefox', 'camoufox']) {
    await assert.rejects(openChromiumTransport({ ...peer(), adapter }, scope), { code: 'UNSUPPORTED_TRANSPORT' });
  }
  const browser = peer();
  for (const key of Object.keys(scope)) {
    await assert.rejects(openChromiumTransport(browser, { ...scope, [key]: undefined }), { code: 'INVALID_TARGET' });
  }
  browser.ws.origin = 'chrome-extension://' + 'b'.repeat(32);
  await assert.rejects(openChromiumTransport(browser, scope), { code: 'UNSUPPORTED_TRANSPORT' });
  assert.equal(browser.ws.frames.length, 0);
});

test('late replies, cancellation, wrong channels and disconnects cannot replay a command', async () => {
  const browser = peer();
  const page = await openChromiumTransport(browser, scope);
  const { ws } = browser;
  await assert.rejects(page.send('Runtime.evaluate', {}, 'foreign'), { code: 'INVALID_FRAME' });
  const controller = new AbortController();
  const pending = page.send('Input.insertText', { text: 'fixture' }, undefined, { signal: controller.signal });
  const first = ws.frames.at(-1);
  ws.reply({ ...first, channel: 'other' }, { wrong: true });
  controller.abort();
  await assert.rejects(pending, { code: 'ABORTED' });
  ws.reply(first, { tooLate: true });
  const timed = page.send('Page.getFrameTree', {}, undefined, { timeoutMs: 10 });
  await assert.rejects(timed, { code: 'BROWSER_OPERATION_TIMEOUT' });
  const lost = page.send('Input.dispatchKeyEvent', { key: 'Q' });
  ws.readyState = 3;
  ws.emit('close');
  await assert.rejects(lost, { code: 'BROWSER_SESSION_POISONED', stage: 'after_dispatch' });
  await assert.rejects(page.send('Page.enable'), { code: 'BROWSER_SESSION_POISONED' });
  await page.close();
  assert.equal(ws.frames.filter(frame => frame.method?.startsWith('Input.')).length, 2);
  assert.equal(ws.listenerCount('message'), 0);
  assert.equal(ws.listenerCount('close'), 0);
});
