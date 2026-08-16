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

- `/ai` or `/ai status` - show the current provider configuration and setup help
- `/ai agentrouter` - configure the recommended AgentRouter base URL and model
- `/ai set <https-base-url> <model>` - configure another OpenAI-compatible endpoint
- `/ai cancel` - cancel an active API-key setup session
- `/ai clear` - remove the stored provider configuration

After `/ai agentrouter` or `/ai set`, send only the API key in the next Telegram message within 10 minutes. MergeKeeper encrypts the key at rest and asks Telegram to delete the credential message after storage.

AgentRouter is the recommended starting point: [create an AgentRouter account](https://agentrouter.org/register?aff=LSWT).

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
