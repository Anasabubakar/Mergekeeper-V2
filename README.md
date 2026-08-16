# MergeKeeper v2

MergeKeeper is a webhook-driven GitHub PR review agent controlled through Telegram.

## Phase-one stack

- Cloudflare Workers with TypeScript
- Cloudflare D1 for durable state and agent memory
- Cloudflare KV for cache and webhook-event deduplication
- Wrangler for local development and deployment

The Worker currently exposes `GET /health`. It verifies the configured D1 and KV bindings without writing data.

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
