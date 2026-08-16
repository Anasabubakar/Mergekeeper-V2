import assert from "node:assert/strict";
import test from "node:test";

import { handleTelegramWebhook } from "../src/telegram/webhook.ts";

const secret = "telegram-webhook-secret-with-enough-entropy";
const rootMaintainer = maintainer(1, 6276900263);
const env = {
  DB: createDatabase({ firstResults: [rootMaintainer] }),
  GITHUB_APP_SLUG: "mergekeeper",
  TELEGRAM_BOT_TOKEN: "1234567890:test-token",
  TELEGRAM_BOT_USERNAME: "MergeKeeperBot",
  TELEGRAM_MAINTAINER_ID: "6276900263",
  TELEGRAM_WEBHOOK_SECRET: secret
};

test("accepts a signed D1-authorized maintainer update", async () => {
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/status")),
    { ...env, DB: createDatabase({ firstResults: [rootMaintainer] }) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "status" });
});

test("rejects Telegram requests without the configured secret", async () => {
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/status"), {
      "x-telegram-bot-api-secret-token": "wrong-secret"
    }),
    env
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_secret" });
});

test("acknowledges but ignores users without a valid invite", async () => {
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "/start")),
    { ...env, DB: createDatabase({ firstResults: [null] }) }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    accepted: true,
    ignored: "uninvited_user"
  });
});

test("only handles commands in a maintainer's private chat", async () => {
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/status", { chatId: -1001, chatType: "group" })),
    env
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    accepted: true,
    ignored: "non_private_chat"
  });
});

test("lets the root maintainer create a single-use invite link", async () => {
  const database = createDatabase({ firstResults: [rootMaintainer] });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/invite")),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "invite_created" });
  assert.match(
    messages[0].text,
    /^Invite link \(valid for 24 hours\):\nhttps:\/\/t\.me\/MergeKeeperBot\?start=invite_[A-Za-z0-9_-]{43}$/
  );
  assert.match(database.statements[1].bindings[0], /^[a-f0-9]{64}$/);
  assert.equal(messages[0].text.includes(database.statements[1].bindings[0]), false);
});

test("denies invite creation to non-root maintainers", async () => {
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "/invite")),
    { ...env, DB: createDatabase({ firstResults: [maintainer(7, 812345678)] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "invite_denied" });
  assert.equal(messages[0].text, "Only the root maintainer can create invites.");
});

test("claims a valid invite and authorizes the Telegram user", async () => {
  const inviteToken = "A".repeat(43);
  const database = createDatabase({
    firstResults: [null],
    batchResults: [
      [
        result({ changes: 1 }),
        result({ changes: 1 }),
        result({
          results: [
            {
              maintainer_id: 7,
              telegram_user_id: 812345678,
              allowlisted_email: null,
              ai_base_url: null,
              ai_model: null,
              ai_api_key_ciphertext: null,
              ai_api_key_nonce: null,
              ai_api_key_version: null,
              maintainer_created_at: "2026-08-16 12:00:00",
              maintainer_updated_at: "2026-08-16 12:00:00",
              token_hash: "b".repeat(64),
              created_by_maintainer_id: 1,
              claimed_by_maintainer_id: 7,
              expires_at: "2026-08-17T12:00:00.000Z",
              claimed_at: "2026-08-16T12:00:00.000Z",
              invite_created_at: "2026-08-16 11:59:00"
            }
          ]
        })
      ]
    ]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, `/start invite_${inviteToken}`)),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "invite_claimed" });
  assert.equal(messages[0].text, "Connected to MergeKeeperBot. Use /connect to link a GitHub installation.");
});

test("creates a state-bound GitHub App installation link", async () => {
  const database = createDatabase({ firstResults: [maintainer(7, 812345678)] });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "/connect")),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "connect_created" });
  assert.match(
    messages[0].text,
    /^Connect GitHub installation \(valid for 10 minutes\):\nhttps:\/\/github\.com\/apps\/mergekeeper\/installations\/new\?state=[A-Za-z0-9_-]{43}$/
  );
  assert.match(database.statements[1].bindings[0], /^[a-f0-9]{64}$/);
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
    createRequest(createUpdate(6276900263, "/status"), {
      "content-length": String(1024 * 1024 + 1)
    }),
    env
  );

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "payload_too_large" });
});

function createUpdate(senderId, text, { chatId = senderId, chatType = "private" } = {}) {
  return JSON.stringify({
    update_id: 9001,
    message: {
      chat: { id: chatId, type: chatType },
      from: { id: senderId, is_bot: false, first_name: "Maintainer" },
      text
    }
  });
}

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

function createTelegramFetcher(messages) {
  return async (_input, init) => {
    messages.push(JSON.parse(init.body));
    return Response.json({ ok: true, result: { message_id: messages.length } });
  };
}

function createDatabase({ firstResults = [], batchResults = [] } = {}) {
  const database = {
    statements: [],
    prepare(sql) {
      const statement = {
        sql,
        bindings: [],
        bind(...bindings) {
          this.bindings = bindings;
          return this;
        },
        async first() {
          return firstResults.shift() ?? null;
        },
        async run() {
          return result({ changes: 1 });
        }
      };
      database.statements.push(statement);
      return statement;
    },
    async batch(statements) {
      return batchResults.shift() ?? [];
    }
  };
  return database;
}

function maintainer(id, telegramUserId) {
  return {
    id,
    telegram_user_id: telegramUserId,
    allowlisted_email: null,
    ai_base_url: null,
    ai_model: null,
    ai_api_key_ciphertext: null,
    ai_api_key_nonce: null,
    ai_api_key_version: null,
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
}

function result({ changes = 0, results = [] } = {}) {
  return {
    success: true,
    results,
    meta: {
      changes,
      duration: 0,
      last_row_id: 0,
      changed_db: changes > 0,
      rows_read: results.length,
      rows_written: changes,
      size_after: 0
    }
  };
}
