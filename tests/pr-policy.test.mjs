import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { checkPullRequest, issueNumber } from '../scripts/check-pr.mjs';

const repository = 'fixture/project';
const head = 'a'.repeat(40);
const check = response => checkPullRequest(response, 42, repository, head);

function fixture() {
  const reverse = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ id: 'current', state: 'OPEN' }] };
  const issue = {
    number: 41, state: 'OPEN', repository: { nameWithOwner: repository }, closedByPullRequestsReferences: reverse,
  };
  const pr = {
    id: 'current', number: 42, headRefOid: head, baseRefName: 'main', state: 'OPEN',
    body: 'Closes #41\r\n\r\n## Evidence\r\n$(exit 1)',
    closingIssuesReferences: { totalCount: 1, nodes: [issue] },
  };
  const response = { data: { repository: { nameWithOwner: repository, pullRequest: pr } } };
  return { response, pr, issue, reverse };
}

test('one standalone closing line, including after a PR edit', () => {
  const { response, pr } = fixture();
  assert.equal(check(response), 41);
  for (const body of [
    null, '', 'Closes #', 'Closes #0', 'Closes #01', 'Closes #99999999999999999999',
    'Fixes #41', 'closes #41', 'Closes other/repo#41', 'Closes #41, #42',
    '> Closes #41', '<!-- Closes #41 -->', '```\nCloses #41\n```', '## Notes\nCloses #41',
  ]) assert.throws(() => issueNumber(body), /Start the PR body/);
  pr.body = 'Closes #40';
  assert.throws(() => check(response), /open issue/);
});

test('background references and evidence are allowed without a second closing directive', () => {
  const { pr, response } = fixture();
  for (const text of [
    'History: #12, GH-7 and org/repo#3', 'https://github.com/o/r/issues/9',
    'Screenshot: https://github.com/o/r/pull/12#issuecomment-7', 'Color #123456',
    'The fix follows the example in #12. See [the previous PR](https://github.com/o/r/pull/28).',
  ]) {
    pr.body = 'Closes #41\n\n' + text;
    assert.equal(check(response), 41, text);
  }
  for (const extra of [
    'Closes #41', 'Close #9', 'also CLOSED: #9', 'Fix #9', 'fixes #9', 'fixed: org/repo#9',
    'Resolve #9', 'Resolves GH-9', 'Resolved: https://github.com/o/r/issues/9',
  ]) {
    pr.body = 'Closes #41\n\n' + extra;
    assert.throws(() => check(response), /closing directive/, extra);
  }
});

test('check the API link, issue state, repository, base branch and revision', () => {
  for (const change of [
    ({ pr }) => { pr.baseRefName = 'other'; },
    ({ pr }) => { pr.state = 'CLOSED'; },
    ({ pr }) => { pr.number++; },
    ({ pr }) => { pr.headRefOid = 'outdated'; },
    ({ pr }) => { pr.closingIssuesReferences = { totalCount: 0, nodes: [] }; },
    ({ pr }) => { pr.closingIssuesReferences.totalCount = 2; },
    ({ issue }) => { issue.repository.nameWithOwner = 'another/project'; },
    ({ issue }) => { issue.state = 'CLOSED'; },
    ({ issue }) => { issue.number++; },
  ]) {
    const data = fixture();
    change(data);
    assert.throws(() => check(data.response), /open PR|open issue|Cannot verify/);
  }
});

test('reject a competing open PR, then recheck the same PR once the conflict is resolved', () => {
  const { response, reverse } = fixture();
  const competing = { id: 'draft', state: 'OPEN' };
  reverse.nodes.push(competing);
  reverse.totalCount++;
  assert.throws(() => check(response), /Another open PR/);
  competing.state = 'CLOSED';
  assert.equal(check(response), 41);
});

test('missing permissions, partial responses and incomplete reverse links fail closed', () => {
  const { response, reverse } = fixture();
  assert.throws(() => check(null), /Cannot verify/);
  assert.throws(() => check({ ...response, errors: [{ type: 'FORBIDDEN' }] }), /Cannot verify/);
  reverse.pageInfo.hasNextPage = true;
  assert.throws(() => check(response), /incomplete/);
  reverse.pageInfo.hasNextPage = false;
  reverse.nodes = [];
  assert.throws(() => check(response), /incomplete/);
  reverse.totalCount = 0;
  assert.throws(() => check(response), /incomplete/);
  reverse.totalCount = 1;
  reverse.nodes = [null];
  assert.throws(() => check(response), /incomplete/);
});

test('the CLI reports only the result, never the response text', () => {
  const { response } = fixture();
  const run = input => spawnSync(process.execPath, ['scripts/check-pr.mjs', '42'], {
    encoding: 'utf8', input, env: { ...process.env, GITHUB_REPOSITORY: repository, PR_HEAD_SHA: head },
  });
  const valid = run(JSON.stringify(response));
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /issue #41/);
  assert.doesNotMatch(valid.stdout, /exit 1/);
  const invalid = run('private-response');
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(invalid.stderr, /private-response/);
});
