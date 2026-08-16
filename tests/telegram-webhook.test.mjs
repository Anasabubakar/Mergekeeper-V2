import assert from "node:assert/strict";
import test from "node:test";

import { handleTelegramWebhook } from "../src/telegram/webhook.ts";

const secret = "telegram-webhook-secret-with-enough-entropy";
const env = {
  TELEGRAM_MAINTAINER_ID: "6276900263",
  TELEGRAM_WEBHOOK_SECRET: secret
};
const update = JSON.stringify({
  update_id: 9001,
  message: {
    chat: { id: 6276900263, type: "private" },
    from: { id: 6276900263, is_bot: false, first_name: "Fuhad" },
    text: "/status"
  }
});

test("accepts a signed maintainer Telegram update", async () => {
  const response = await handleTelegramWebhook(createRequest(update), env);

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, updateId: 9001 });
});

test("rejects Telegram requests without the configured secret", async () => {
  const response = await handleTelegramWebhook(
    createRequest(update, { "x-telegram-bot-api-secret-token": "wrong-secret" }),
    env
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_secret" });
});

test("acknowledges but ignores non-maintainer messages", async () => {
  const unauthorizedUpdate = update.replaceAll("6276900263", "812345678");
  const response = await handleTelegramWebhook(createRequest(unauthorizedUpdate), env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    accepted: true,
    ignored: "unauthorized_sender"
  });
});

test("rejects malformed JSON after authenticating the request", async () => {
  const response = await handleTelegramWebhook(createRequest("not-json"), env);

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_json" });
});

test("requires POST requests", async () => {
  const response = await handleTelegramWebhook(
    new Request("https://example.com/webhooks/telegram", {
      method: "GET",
      headers: { "x-telegram-bot-api-secret-token": secret }
    }),
    env
  );

  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
});

test("rejects oversized Telegram updates", async () => {
  const response = await handleTelegramWebhook(
    createRequest(update, { "content-length": String(1024 * 1024 + 1) }),
    env
  );

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "payload_too_large" });
});

function createRequest(body, overrides = {}) {
  return new Request("https://example.com/webhooks/telegram", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": secret,
      ...overrides
    },
    body
  });
}
