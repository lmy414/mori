import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { load } from 'js-yaml';
import { issueNumber } from '../scripts/check-pr.mjs';

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const pkg = json('package.json');
const source = pkg.repository.url.replace(/\.git$/, '') + '/blob/main/';

test('source manifests and lockfile agree before the build overwrites Gecko versions', () => {
  const lock = json('package-lock.json');
  assert.equal(lock.name, pkg.name);
  for (const source of [lock, lock.packages[''], json('adapters/chromium/extension/manifest.json'),
    json('adapters/gecko/extension/manifest.json')]) {
    assert.equal(source.version, pkg.version);
  }
  for (const file of new Set(Object.values(pkg.bin))) assert.ok(existsSync(file), file);
});

test('contributor entry points link to real files and commands', () => {
  for (const file of ['AGENTS.md', 'CONTRIBUTING.md', 'SECURITY.md', 'SUPPORT.md', 'README.md',
    'README.zh-CN.md', 'docs/development.md', 'docs/en/development.md']) {
    const text = read(file);
    for (const [, target] of text.matchAll(/\]\(([^\s)]+)\)/g)) {
      if (target.startsWith(source)) {
        assert.ok(existsSync(target.slice(source.length).split('#')[0]), `${file} → ${target}`);
      } else if (!/^(?:[\w+.-]+:|#)/.test(target)) {
        assert.ok(existsSync(resolve(dirname(file), target.split('#')[0])), `${file} → ${target}`);
      }
    }
    for (const [, script] of text.matchAll(/\bnpm run ([\w:-]+)/g)) {
      assert.ok(Object.hasOwn(pkg.scripts, script), `${file} → ${script}`);
    }
    for (const [, script] of text.matchAll(/\bnode ((?:tests|scripts|bin)\/[\w.-]+\.mjs)/g)) {
      assert.ok(existsSync(script), `${file} → ${script}`);
    }
  }
});

test('GitHub forms have distinct fields, working support routes and one PR link slot', () => {
  for (const form of ['bug', 'change']) {
    const { name, description, body } = load(read(`.github/ISSUE_TEMPLATE/${form}.yml`));
    assert.ok(name && description);
    const fields = body.filter(field => field.type !== 'markdown');
    assert.ok(fields.some(field => field.validations?.required));
    assert.equal(new Set(fields.map(field => field.id)).size, fields.length);
    for (const field of fields) assert.ok(field.id && field.attributes.label);
  }
  const config = load(read('.github/ISSUE_TEMPLATE/config.yml'));
  for (const { url } of config.contact_links) {
    assert.ok(url.startsWith(source) && existsSync(url.slice(source.length)), url);
  }
  const template = read('.github/pull_request_template.md');
  assert.throws(() => issueNumber(template));
  assert.equal(issueNumber(template.replace('Closes #', 'Closes #41')), 41);
});

test('checks run on PR edits and main with read-only jobs and pinned actions', () => {
  const workflow = load(read('.github/workflows/checks.yml'));
  assert.deepEqual(Object.keys(workflow.on).sort(), ['pull_request', 'push']);
  assert.ok(workflow.on.push.branches.includes('main'));
  for (const event of ['opened', 'reopened', 'synchronize', 'edited']) {
    assert.ok(workflow.on.pull_request.types.includes(event), event);
  }
  for (const job of Object.values(workflow.jobs)) {
    for (const scope of Object.values(job.permissions ?? workflow.permissions)) assert.equal(scope, 'read');
    for (const step of job.steps) {
      if (step.uses) assert.match(step.uses, /^actions\/[\w-]+@[0-9a-f]{40}$/);
      if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
    }
  }
});
