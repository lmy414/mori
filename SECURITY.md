# Security reports · 安全报告

**Do not post vulnerabilities, credentials or private data in issues, PRs or Actions logs.** If available, use **Security → Report a vulnerability** on the [repository security page](https://github.com/lmy414/mori/security). Include affected versions, platform, impact and minimal reproduction steps with synthetic data.

If that button is absent, use a private contact already verified with the maintainer. If none is available, request only that private vulnerability reporting be enabled through the [improvement form](https://github.com/lmy414/mori/issues/new?template=change.yml). Withhold all incident details until a private channel exists. Do not infer an address from commits, package metadata or extension IDs.

勿公开漏洞细节。先看仓库 Security 页有没有“Report a vulnerability”。如果没有，使用已核实的维护者私密渠道。没有渠道时，只请求启用 GitHub 私密漏洞报告，不透露问题类型、受影响目标或复现材料。

Keep reports private through triage and coordinated disclosure. Redact account names, local paths, URLs, tokens, cookies, screenshots, profiles and conversation data. If a secret leaked, revoke or rotate it promptly and contact the maintainer privately. Never test on someone else's session. Maintainers should reproduce in isolation, agree on disclosure timing and ship a tested fix before publishing a sanitized advisory.
