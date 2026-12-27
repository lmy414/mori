import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { connectMcp } from './mcp-client.mjs';
import { createGuideDelivery } from '../lib/browser-use/guidance.mjs';
import { programWarnings, statusEvidence } from '../lib/browser-use/evidence.mjs';

const root = new URL('../', import.meta.url);
const read = file => readFile(new URL(file, root), 'utf8');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('the shipped guide is pinned, complete and recoverable over stdio without page access', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mori-guide-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client } = await connectMcp(dir, { profile: 'programs' });
  t.after(() => client.close());
  assert.match(client.getInstructions() ?? '', /observe.*guide/);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['observe', 'execute']);
  for (const tool of tools) assert.match(tool.description, /guide/);
  const request = { name: 'observe', arguments: { guide: true } };
  const result = await client.callTool(request);
  const guide = result.structuredContent.programGuide;
  assert.equal(JSON.parse(result.content[0].text).programGuide, guide);
  assert.ok(Buffer.byteLength(result.content[0].text) < 16 * 1024);
  const manifest = JSON.parse(await read('vendor/minimax-code/guidance.json'));
  assert.equal(manifest.commit, '83d6ef829e74471eef2ab0adfac9fad361c71967');
  assert.equal(sha(guide), manifest.localSha256['lib/browser-use/guide.md']);
  assert.equal(await read('lib/browser-use/guide.md'), guide);
  for (const [file, hash] of Object.entries(manifest.sha256)) {
    assert.equal(sha(await read('vendor/minimax-code/' + file)), hash, file);
  }
  assert.match(guide, /One sub-goal, one program/);
  assert.equal(guide.split(/(?=^## |^### )/m).length, 13);
  assert.match(guide, /interface Page/);
  assert.match(guide, /interface Locator/);
  assert.match(guide, /WriteOutcomeUnknown/);
  assert.equal(guide.match(/\x60{3}js\n/g)?.length, 6);
  assert.doesNotMatch(guide + JSON.stringify(tools) + client.getInstructions(),
    /emao_browser|\bsequence\b|\brun_script\b|\brun_code\b|page\.(evaluate|goto|reload|screenshot|handleDialog)|browser\.newPage|\.bringToFront\(|\bN7Q4\b|北仓|仓库库存/);
  assert.deepEqual(await client.callTool(request), result);
  for (const other of [{ operationId: 'lookup' }, { url: 'https://unused.invalid' }, { pageId: 'other' }]) {
    const mixed = await client.callTool({ name: 'observe', arguments: { guide: true, ...other } });
    assert.equal(mixed.isError, true);
  }
  assert.deepEqual(await readdir(dir), []);
});

test('a broken package cannot silently serve missing, modified or mismatched guidance', async t => {
  for (const issue of ['missing', 'modified', 'mismatch']) {
    const dir = await mkdtemp(path.join(tmpdir(), 'mori-guide-package-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const lib = path.join(dir, 'lib', 'browser-use');
    const vendor = path.join(dir, 'vendor', 'minimax-code');
    await mkdir(lib, { recursive: true });
    await mkdir(vendor, { recursive: true });
    const entry = path.join(lib, 'guidance.mjs');
    await writeFile(entry, await read('lib/browser-use/guidance.mjs'));
    if (issue !== 'missing') await writeFile(path.join(lib, 'guide.md'),
      issue === 'modified' ? 'old guide' : await read('lib/browser-use/guide.md'));
    await writeFile(path.join(vendor, 'guidance.json'), await read('vendor/minimax-code/guidance.json'));
    await writeFile(path.join(vendor, 'programs.json'),
      issue === 'mismatch' ? '{"commit":"old"}' : await read('vendor/minimax-code/programs.json'));
    const packaged = await import(pathToFileURL(entry));
    assert.throws(() => packaged.createGuideDelivery(), {
      missing: /ENOENT/, modified: /integrity/, mismatch: /revisions differ/
    }[issue]);
  }
});

test('guide delivery is per conversation and recoverable after context loss without editing a receipt', async () => {
  const guide = await read('lib/browser-use/guide.md');
  const deliver = createGuideDelivery();
  const page = { ok: true, observation: { title: 'untrusted' } };
  const reload = session => deliver(session, { ok: true }, { guideOnly: true });
  const denied = { ok: false, code: 'TAB_NOT_CONTROLLED' };
  assert.deepEqual(deliver('a', denied).structuredContent, denied);
  const first = deliver('a', page);
  assert.equal(first.structuredContent.programGuide, guide);
  assert.equal(JSON.parse(first.content[0].text).programGuide, guide);
  assert.deepEqual(deliver('a', page).structuredContent, page);
  assert.equal(deliver('b', page).structuredContent.programGuide, guide);
  // A client can drop a field, either end of the text or the entire turn.
  for (const lost of [first.content[0].text.slice(500), first.content[0].text.slice(0, -500), '{}']) {
    assert.ok(!lost.includes(JSON.stringify(guide)));
    assert.equal(JSON.parse(reload('a').content[0].text).programGuide, guide);
  }
  assert.equal(createGuideDelivery()('a', page).structuredContent.programGuide, guide);
  const receipt = { ok: true, status: 'completed', value: 0, writes: [] };
  const direct = deliver('cold', receipt, { execute: true });
  assert.deepEqual(direct.structuredContent, receipt);
  assert.equal(direct.content[1].text, guide);
  assert.deepEqual(deliver('cold', receipt, { execute: true }).content, direct.content.slice(0, 1));
  // Include JSON escapes and multi-byte text. A skipped offer must not consume the session.
  const title = '語"\n';
  const size = Buffer.byteLength(JSON.stringify({ programGuide: guide, ok: true, observation: { title } }));
  const exact = { ok: true, observation: { title: title + 'x'.repeat(19 * 1024 - size) } };
  const atLimit = deliver('limit', exact);
  assert.equal(Buffer.byteLength(atLimit.content[0].text), 19 * 1024);
  assert.equal(atLimit.structuredContent.programGuide, guide);
  const over = { ok: true, observation: { title: exact.observation.title + 'x' } };
  for (const id of ['retry', 'explicit']) {
    const skipped = deliver(id, over);
    assert.deepEqual(skipped.structuredContent, over);
    assert.equal(skipped.content[0].text, JSON.stringify(over));
  }
  assert.equal(deliver('retry', page).structuredContent.programGuide, guide);
  assert.equal(reload('explicit').structuredContent.programGuide, guide);
  for (const size of [2800, 9000]) {
    const result = { ok: true, value: '測'.repeat(size), writes: [{ op: 'click', status: 'completed' }] };
    const large = deliver(size, result, { execute: true });
    assert.deepEqual(large.content, [{ type: 'text', text: JSON.stringify(result) }]);
    assert.deepEqual(large.structuredContent, result);
    assert.equal(reload(size).structuredContent.programGuide, guide);
  }
});

test('program warnings preserve stop and read limits without returning arbitrary logs', () => {
  const unsafe = 'private-fixture-42';
  assert.deepEqual(programWarnings({ stateNote: unsafe, stopNote: unsafe, valueCut: true },
    [{ pendingNavigation: true, url: unsafe }], true), [
    'READ_TRUNCATED', 'VALUE_TRUNCATED', 'READ_DURING_NAVIGATION', 'PROGRAM_STOPPED', 'STATE_NOT_SAVED'
  ]);
  assert.deepEqual(programWarnings({ console: unsafe }, [{ target: unsafe }], false), []);
  const sample = { status: ['second', 'first'], choices: [], busy: false, settled: true };
  assert.equal(statusEvidence(['first', 'second'], sample).statusChange, 'unchanged');
  assert.equal(statusEvidence(undefined, sample).statusChange, 'uncompared');
  assert.deepEqual(statusEvidence(['first'], sample).newStatusIndices, [0]);
  assert.deepEqual(statusEvidence([], { ...sample, busy: true }).newStatusIndices, []);
  assert.deepEqual(statusEvidence([], { ...sample, settled: false }).newStatusIndices, []);
  for (const evidence of [statusEvidence([], sample, true), statusEvidence([], { ...sample, statusTruncated: true })]) {
    assert.equal(evidence.statusChange, 'uncompared');
    assert.deepEqual(evidence.newStatusIndices, []);
  }
  const choicesOnly = statusEvidence([], { ...sample, choicesTruncated: true });
  assert.deepEqual(choicesOnly.newStatusIndices, [0, 1]);
  assert.equal(choicesOnly.choicesTruncated, true);
});
