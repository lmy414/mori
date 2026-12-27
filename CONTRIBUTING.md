# Contributing to Mori

[Agent instructions · 中文](AGENTS.md) · [Development](docs/en/development.md) · [开发与验证](docs/development.md) · [Support](SUPPORT.md) · [Security](SECURITY.md)

## Start from source

Use Git, Node.js 22.19.0 or later with npm, and a fresh working directory. CI uses Node 24 on Windows. GitHub CLI (`gh`) is only needed for the examples that read or update GitHub. Review unfamiliar workflows and dependencies before running code. Keep credentials and personal browser profiles out of the test environment.

```sh
git clone https://github.com/lmy414/mori.git
cd mori
npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org --replace-registry-host=always
npm run check
```

The install uses npm's public registry with the versions and integrity hashes in the lockfile. It skips package lifecycle scripts. The check builds three targets, lints both Gecko builds, runs `npm test` and runs `npm run test:startup` against a temporary broker. After installation these steps need no GitHub login, real browser, native registration, signing key or model. For a quick exercise run `node --test tests/pr-policy.test.mjs`. See the [test matrix](docs/en/development.md#choose-tests-by-impact) for additional coverage.

## One issue, one branch, one PR

1. Outline the problem, boundaries, verification and rollback. Search existing work, including closed issues and merged PRs. Replace the search terms with symptoms, module names or error codes.
   ```sh
   gh issue list --state all --search "reconnect"
   gh pr list --state all --search "reconnect"
   gh pr list --state open --json number,headRefName,closingIssuesReferences
   ```
2. For each independent change, open or claim one issue before editing. Include acceptance criteria. Check assignees, recent comments, linked PRs and remote branches. If authorized, assign yourself or leave a claim with the planned branch and scope. Refresh before starting. When sharing an account, coordinate by branch too. Resolve conflicting claims with the maintainer.
3. From a clean checkout, fetch `origin/main`, then use `git switch --no-track -c mori/NUMBER-topic origin/main` with the real number and topic. Use a separate directory for parallel work. Preserve others’ changes. Never push to `main` or force-push over revisions.
4. Reproduce on the base commit. Add a failing regression where practical and retest the same input. Include negative cases and the smallest matching fix. Keep its tests, regenerated tracked bundles and relevant docs together. Use a short imperative commit subject describing the effect.
5. Before pushing, review `git diff --cached`, `git diff --cached --check` and the complete change against `origin/main`. Check file lists, secrets, permissions and unintended changes. Share only sanitized evidence. Push the topic branch and open one PR into `main` using the [template](.github/pull_request_template.md). Append fixes to that PR.

## Reuse and attribution

Before building a complex mechanism, check Mori’s existing code and dependencies for a match. Prefer a proven open-source implementation when it fits the platform and license terms. Weigh added permissions, bundle size and maintenance cost. Explain in the PR what you chose and why, including any concrete obstacle to direct reuse.

When you draw on outside work, add a short note near the function or module. Describe what you used and what changed locally. For third-party code, verify and cite the license. Preserve required license texts, copyright and attribution notices in source and distributions, updating [third-party notices](THIRD_PARTY_NOTICES.md) as needed.

- For a **direct copy** or **adapted port**, say which and cite the project, exact release or full commit, file and symbol.
- For a **dependency**, name the package and API and pin the resolved version in the lockfile.
- For **architecture only**, credit the idea and cite the relevant section, such as “现在的基本流程” in [gaocegege’s Browser Use article](https://gaocegege.com/Blog/genai/browser-use-evolution). If the idea comes from a public repository such as [MiniMax Code](https://github.com/MiniMax-AI/minimax-code), cite the exact release or full commit, file and symbol you inspected. These examples illustrate attribution only. Do not copy article text or use private implementations.

## Review and recovery

Start the PR body with exactly `Closes #N` on its own line, replacing N with the open issue number. Reference earlier issues, PRs or evidence freely for context. Use a closing directive only on the first line, even for the same issue. Keep closing keywords out of commits. Verify the **Development** panel. Check the latest revision with `gh pr view --json baseRefName,headRefOid,closingIssuesReferences,mergeable,reviewDecision,reviews,statusCheckRollup` and inspect review threads. Record command results, environment, failures, skipped checks, risks and rollback in the PR. A passing check does not grant approval.

For a live read-only recheck in Bash, replace 42 in both places. Run in the target repository with read access to issues and PRs.

```sh
gh api graphql -F query=@scripts/pr.graphql -F owner='{owner}' -F repo='{repo}' -F number=42 | node scripts/check-pr.mjs 42
```

`PR issue` compares the current body with GitHub's actual closing links and checks the reverse links for another open PR, including drafts. Missing permissions, incomplete data and more than 100 reverse links fail the check. Inspect the issue before retrying. Wait for indexing if the association changed. Never add a write token to make a read succeed.

Another PR, an issue closure or a manual link change can make an earlier result stale. Recheck just before merging. Review the scope, claims, branch history, commit messages, linked issues, workflow changes and evidence by hand. Resolve competing work with the authors. Leave unmerged issues open. If a check fails, keep a private handoff with the failing revision and next action. On return, refresh the remote, compare the current branch and review threads, then rerun the failed case and affected suites.

## Maintainer setup

The [workflow](.github/workflows/checks.yml) runs `Mori checks` on pushes to main and on PRs into main, including body edits. It also checks for stale tracked Chromium output. `PR issue` runs only on PRs. Fork runs may await a maintainer's workflow approval. Inspect the diff before allowing a run. These checks use read-only permissions and no project secrets. Changes to the workflow or validator itself need careful review.

- For the first PR, verify both job names, revision and results on GitHub. If no run starts, record the local commands, the live query and `git diff --exit-code --stat -- adapters/chromium/extension`. Check the first main push after merge and both jobs on the next real PR. Confirm a normal PR description update starts a fresh run.
- Only an administrator can enforce this policy. Once the checks have run, target `main` in a branch ruleset. Require a PR, **zero** required approvals for a solo maintainer, resolved conversations and both status checks from GitHub Actions. Block force pushes and deletions. Avoid mandatory owner approval, merge queues and required platform-specific manual tests. Keep the previous settings for rollback.
- Verify action release tags and commit IDs upstream before updating full SHA pins and version comments. Run `actionlint .github/workflows/checks.yml` and the local checks. When renaming or removing a required job, update the ruleset first to avoid permanently pending PRs.
- For a regression, use a new issue and reversal PR from current main. Revert the merge with `git revert -m 1 <merge-sha>` or a squash with `git revert <sha>`. Run the affected checks and verify recovery. If a required check itself breaks, have the administrator restore the previous rule or remove just that requirement temporarily. Reinstate it after verifying the fix. See [release maintenance](docs/en/development.md#packaging) for build and signing boundaries.
