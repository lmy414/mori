import { readFileSync } from 'node:fs';

export function issueNumber(body) {
  const [line, ...rest] = (body ?? '').split(/\r?\n/);
  const number = Number(/^Closes #([1-9]\d*)$/.exec(line)?.[1]);
  if (!Number.isSafeInteger(number)) throw Error('Start the PR body with one line: Closes #123 (use the real issue number).');
  // GitHub can collapse repeated directives for the same issue into one link.
  // Plain references to prior work and screenshots do not close an issue.
  const closing = /\b(?:close[sd]?|fix(?:ed|es)?|resolve[sd]?)(?:\s*:\s*|\s+)(?:(?:[\w.-]+\/[\w.-]+)?#|GH-|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/)\d+/i;
  if (closing.test(rest.join('\n'))) {
    throw Error('Use a closing directive only on the first line. Cite prior work without a closing keyword.');
  }
  return number;
}

// Check live GitHub links in both directions. A matching line alone cannot establish ownership.
export function checkPullRequest(response, number, repository, head) {
  const repo = response?.data?.repository;
  const pr = repo?.pullRequest;
  if (response?.errors?.length || !repo?.nameWithOwner || !pr?.id || pr.number !== number ||
      (repository && repo.nameWithOwner !== repository) || (head && pr.headRefOid !== head)) {
    throw Error('Cannot verify this PR. Check read access, repository, number and current head, then retry.');
  }
  if (pr.state !== 'OPEN' || pr.baseRefName !== 'main') throw Error('Expected an open PR into main.');
  const expected = issueNumber(pr.body);
  const links = pr.closingIssuesReferences;
  const issue = links?.nodes?.[0];
  if (links?.totalCount !== 1 || links.nodes?.length !== 1 || issue?.number !== expected ||
      issue.state !== 'OPEN' || issue.repository?.nameWithOwner !== repo.nameWithOwner) {
    throw Error('GitHub must link exactly the requested open issue in this repository. Check the Development panel.');
  }
  const reverse = issue.closedByPullRequestsReferences;
  if (reverse?.pageInfo?.hasNextPage !== false || !Array.isArray(reverse.nodes) ||
      reverse.nodes.length !== reverse.totalCount || reverse.nodes.some(link => !link?.id || !link.state) ||
      !reverse.nodes.some(link => link.id === pr.id && link.state === 'OPEN')) {
    throw Error('Issue links are incomplete. Inspect linked PRs and retry once GitHub has indexed the change.');
  }
  if (reverse.nodes.some(link => link.state === 'OPEN' && link.id !== pr.id)) {
    throw Error('Another open PR already targets this issue. Coordinate revisions on the existing PR.');
  }
  return expected;
}

if (import.meta.main) {
  try {
    const response = JSON.parse(readFileSync(0, 'utf8'));
    const issue = checkPullRequest(response, Number(process.argv[2]), process.env.GITHUB_REPOSITORY, process.env.PR_HEAD_SHA);
    console.log(`Verified one open issue #${issue} and one linked open PR.`);
  } catch (error) {
    // JSON parse errors can include arbitrary response text.
    console.error(error instanceof SyntaxError ? 'No valid GitHub response. Check gh authentication and read access.' : error.message);
    process.exitCode = 1;
  }
}
