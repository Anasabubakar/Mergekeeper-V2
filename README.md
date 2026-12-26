# MergeKeeper v2

MergeKeeper is a webhook-driven GitHub PR review agent controlled through Telegram.

## Anas’s open-source defaults

Every selected repository under **Anasabubakar** inherits the same advisory policy.
The GitHub App installation controls enrollment. Do not install this fork on other owners or organizations, where upstream automation remains active.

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

## Fresh installation

1. Create a dedicated Worker, D1 database and KV namespace. Replace the two zero IDs and all four SET_ placeholders in a private deployment copy of wrangler.jsonc. Never reuse upstream bindings or credentials.
2. Create a private GitHub App. Use `/github/setup` for setup and `/webhooks/github` for signed webhook deliveries on the Worker URL. Grant read access for code, PRs, checks, commit statuses and Actions, plus Issues write for PR comments. Subscribe to PRs, issue comments, checks, statuses and workflow events. Leave code and Actions write disabled.
3. Configure the five required Worker secrets listed in wrangler.jsonc using secret storage. Use independent webhook secrets and a random 32-byte base64url key without padding for AI configuration. Register the Telegram bot webhook at `/webhooks/telegram` with its matching secret token.
4. Run `npm ci`, `npm run check` and `npm run deploy:dry-run`. Apply D1 migrations to the fresh database. Inspect the maintainers table for upstream seed accounts. Before enabling webhooks, ensure only your own numeric Telegram user ID is provisioned in maintainers.telegram_user_id. Verify bindings and run `npm run deploy`. Check `/health`.
5. In the private bot chat use `/ai` and `/connect`. Select a single pilot repository. Test missing and valid closing links, a failing test, a green build and a second push. Verify the bot comments without approving or merging. Expand the selected repository list after the pilot. Add future projects there too.
6. To stop reviews, suspend the App installation and disable the Worker cron triggers. Remove individual repositories from the installation to opt out. Roll back the Worker to a known advisory version only.
