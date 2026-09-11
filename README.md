# MergeKeeper v2

MergeKeeper is a webhook-driven GitHub PR review agent controlled through Telegram.

## Phase-one stack

- Cloudflare Workers with TypeScript
- Cloudflare D1 for durable state and agent memory
- Cloudflare KV for cache and webhook-event deduplication
- Wrangler for local development and deployment

The Worker currently exposes `GET /health`. It verifies the configured D1 and KV bindings without writing data.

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

## GitHub App configuration

Two things are configured on github.com rather than in this repository:

**Permissions.** Approving a first-time contributor's stalled workflow run needs the `actions: write` permission. Add it under Developer settings → GitHub Apps → the app → Permissions & events; existing installations must accept the updated grant before the approval takes effect.

**App icon.** MergeKeeper always acts as its own bot identity - every write authenticates with a GitHub App JWT and installation token (`src/github/app-auth.ts`), never a personal token. If its comments show a maintainer's personal photo, that is the App's icon, which GitHub defaults to the creator's avatar. Change it once under Developer settings → GitHub Apps → the app → General → App icon. One App serves every installation, so that single change applies across all repositories; there is no per-repository icon.

## Asking for a review from GitHub

Webhooks are the primary path, but a delivery can be dropped. Commenting `@mergekeeper review` on a pull request runs a fresh review. The PR author can trigger a review of their own PR; anyone else needs write access to the repository. A 15-minute poll also picks up pull requests whose webhook never arrived at all.

## Local development

```sh
npm install
npm run cf-typegen
npm run dev
```

Wrangler runs against local D1 and KV storage by default. Use `npm run check` for generated binding types and TypeScript validation.

## Deployment

```sh
npm run deploy
```

Deployments use the Cloudflare account-bound D1 and KV resources configured in `wrangler.jsonc`. Secrets will be added through Wrangler in their respective integration phases and are not stored in this repository.
