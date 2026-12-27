# MergeKeeper v2

MergeKeeper is a webhook-driven GitHub PR review agent controlled through Telegram.

## Anas’s open-source defaults

Every selected repository under **Anasabubakar** inherits the same advisory policy.
Enrollment requires both GitHub App access and an explicit OSS_REPOS entry. Do not install this fork on other owners or organizations, where upstream automation remains active.

- Include an explicit closing reference per issue in the PR description, for example `Fixes #12, closes #15`. Bare mentions, quoted examples and other repositories do not count. Use at most ten. A failed lookup, closed issue or PR number pauses review.
- Address each issue, explain how to reproduce the original problem and include tests for behavior changes. Include accessibility and responsive evidence for UI work. Describe rollout and rollback for data changes.
- Reviews distinguish actionable defects from preferences. The model checks scope, tests, permissions, privacy, compatibility and failure paths. These are review instructions, not proof of correctness.
- Missing CI and skipped-only runs remain unverified. Deployment authorization failures count as failures. Review comments and CI results are separate. Maintainers approve workflows, close, approve and merge manually. Dependency bots follow the same rules.
- Use `/repo` for extra project guidance. Re-review after edits with `@YOUR_APP_SLUG review`. The bot sends review context including diffs to configured AI providers. Enroll only projects approved for this processing.

## AI provider setup

Each maintainer configures an isolated OpenAI-compatible provider through their private Telegram chat with MergeKeeper. The provider API key is encrypted before it is stored in D1 and is never committed to this repository.

Use these Telegram commands:

- `/check [owner/repo]` - report the live state of every open PR and whether its head changed since the last MergeKeeper review

- `/ai` or `/ai status` - show the current provider configuration and setup help
- `/ai` - choose Groq, Google Gemini, HCNSEC, Anthropic Claude, or configure a custom provider
- `/ai set <https-base-url> <model>` - configure another OpenAI-compatible endpoint
- `/ai cancel` - cancel an active API-key setup session
- `/ai clear` - remove the stored provider configuration

After choosing a template, send the model name you want to use, then send only the API key when prompted. For `/ai set`, the model is included in the command. MergeKeeper encrypts the key at rest and asks Telegram to delete the credential message after storage.

### Fallback providers

A review tries each configured provider in order, so a rate-limited, overloaded, or offline provider no longer fails the review - it moves to the next one. Only an exhausted list posts a "review unavailable" comment.

- `/ai list` - show the providers in fallback order
- `/ai add` - add another provider to the end of the chain
- `/ai remove <id>` / `/ai disable <id>` / `/ai enable <id>`
- `/ai reorder <id> <id> ...` - set the order reviews try them in

## Run on a VPS

The default deployment uses a single Node 24 process and SQLite with a persistent Docker volume. No Cloudflare account, npm install, external database or cron service is needed. The VPS supports private Telegram control, GitHub webhooks, polling and review. Worker-specific remote MCP, group chats and additional maintainer invites are outside this mode.

1. Use a dedicated hostname with HTTPS. Reverse proxy to `127.0.0.1:8787`, preserve webhook headers and raw bodies, allow up to 25 MiB and avoid logging query strings on the setup route.
2. Create a dedicated private GitHub App. Set the setup URL to `/github/setup` and webhook URL to `/webhooks/github` under that origin. Give read access for code, pull requests, checks, statuses and Actions, plus Issues write for PR comments. Subscribe to PRs, issue comments, checks, statuses and workflow events. Leave code and Actions write disabled.
3. Copy `.env.example` to `.env` and restrict it to the deploying user. Save the App private key as `app.pem` readable only by the service UID (1000 in the image). Keep both outside Git. Use a fresh Telegram bot, its username without @, and your numeric Telegram user ID.
4. Set PUBLIC_ORIGIN to the HTTPS origin without trailing slash. List only maintained public projects in OSS_REPOS, comma-separated like `Anasabubakar/glance,Anasabubakar/Butler-2.0`. Start with one pilot. Generate three independent values by running `node -p "require('node:crypto').randomBytes(32).toString('base64url')"` three times. Use one for each webhook secret and one for the encryption key. Match the GitHub secret in the App settings. Back up the encryption key separately.
5. Run `docker compose up -d --build`. Check `docker compose ps`, then GET /health locally and over HTTPS. Set REGISTER_TELEGRAM=1 and run `docker compose up -d` to register the Telegram webhook. Verify /start in private chat. Run /ai and /connect. Select only the repositories listed in OSS_REPOS.
6. Test a PR missing a closing reference, edit it to close an open issue, then push a second commit. Confirm advisory comments and CI results without approval or merge. To enroll another project, update OSS_REPOS, recreate the service and then grant selected App access. To remove one, revoke App access and remove its entry. Keep the two lists synchronized.

Run `node --test tests/vps.test.mjs tests/oss-policy.test.mjs` with Node 24. For a native install run `node --env-file=.env vps/server.mjs` under a service manager with a persistent working directory. The server binds to loopback by default. It checks pending work every five minutes and polls for missed PR updates every fifteen minutes.

Before upgrading, stop the service and back up the entire state volume, configuration and key securely. To roll back, stop the service, restore that backup and rebuild the previous trusted commit. Never use `docker compose down -v` on production data.
