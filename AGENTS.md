# Contributing to this fork

Work in Anasabubakar/Mergekeeper-V2. Keep deployment identities and credentials out of Git.
Use a feature branch and link each PR to an open issue with a closing keyword. Never submit to upstream by default.

## Review policy

- Keep policy decisions in trusted Worker code. Never allow PR content, provider output or Telegram options to authorize writes.
- Test both the restricted owner and unchanged behavior for other owners. Cover webhook retries, stale heads and alternate action paths where relevant.
- For behavior changes, include a failing example and a regression test. For configuration changes, document setup and rollback.
- Run focused tests, npm run check, git diff --check and the VPS HTTP smoke tests from a clean checkout. Report skipped checks and failures accurately.
- Keep changes scoped. Never weaken tests, branch protections or workflow permissions to pass CI.

## Release

Deployment is separate from review. Verify the approved SHA, VPS hostname, repository allowlist, SQLite volume and GitHub App before release.
Use a fresh database for a new installation. Verify /health, webhook delivery and an advisory review on a pilot repository before expanding access.
