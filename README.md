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
- `/ai` - choose Groq, Google Gemini, HCNSEC, or configure a custom provider
- `/ai set <https-base-url> <model>` - configure another OpenAI-compatible endpoint
- `/ai cancel` - cancel an active API-key setup session
- `/ai clear` - remove the stored provider configuration

After choosing a template, send the model name you want to use, then send only the API key when prompted. For `/ai set`, the model is included in the command. MergeKeeper encrypts the key at rest and asks Telegram to delete the credential message after storage.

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
