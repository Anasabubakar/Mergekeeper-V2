import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { handleGitHubWebhook } from "../src/github/webhook.ts";

const secret = "test-webhook-secret-with-enough-entropy";
const payload = JSON.stringify({
  action: "opened",
  installation: { id: 154187830 },
  repository: { full_name: "K1NGD4VID/Mergekeeper-V2" }
});

test("accepts a valid signed GitHub event", async () => {
  const response = await handleGitHubWebhook(createRequest(payload), {
    GITHUB_WEBHOOK_SECRET: secret
  });

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    delivery: "delivery-123",
    event: "pull_request",
    handled: true
  });
});

test("persists and alerts the installation owner when a new PR links multiple issues", async () => {
  const multiIssuePayload = createMultiIssuePayload();
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    },
    { id: 19 },
    { id: 23 }
  ]);
  const kv = createKv();
  let telegramRequest;
  let background;

  const response = await handleGitHubWebhook(
    createRequest(multiIssuePayload),
    {
      DB: database,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      telegramFetcher: async (input, init) => {
        telegramRequest = new Request(input, init);
        return Response.json({ ok: true, result: { message_id: 81 } });
      },
      waitUntil: (promise) => {
        background = promise;
      }
    }
  );

  assert.equal(response.status, 202);
  await background;
  assert.deepEqual(await telegramRequest.json(), {
    chat_id: 812345678,
    text: [
      "⚠️ Multiple issues — example-org/example-repo #73",
      "Linked issues: #42, #57",
      "Opened by: octocat",
      "Your call — reply with the issue number to review against."
    ].join("\n")
  });

  const prInsert = database.statements.find((statement) =>
    statement.sql.includes("INSERT INTO pr_events")
  );
  assert.equal(prInsert.bindings[8], "multiple_linked_issues");
  assert.equal(prInsert.bindings[10], "needs_maintainer_decision");
  assert.equal(prInsert.bindings[14], "delivery-123");
  assert.equal(kv.values.get("github:delivery:delivery-123"), "completed");
});

test("does not send the multiple-issue alert twice for one GitHub delivery", async () => {
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    }
  ]);
  const kv = createKv([["github:delivery:delivery-123", "completed"]]);
  let telegramCalls = 0;

  const response = await handleGitHubWebhook(
    createRequest(createMultiIssuePayload()),
    {
      DB: database,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      telegramFetcher: async () => {
        telegramCalls += 1;
        return Response.json({ ok: true, result: { message_id: 81 } });
      }
    }
  );

  assert.equal(response.status, 202);
  assert.equal(telegramCalls, 0);
  assert.equal(
    database.statements.some((statement) => statement.sql.includes("INSERT INTO pr_events")),
    false
  );
});

test("rejects a request with an invalid signature", async () => {
  const request = createRequest(payload, { "x-hub-signature-256": `sha256=${"0".repeat(64)}` });
  const response = await handleGitHubWebhook(request, { GITHUB_WEBHOOK_SECRET: secret });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_signature" });
});

test("rejects invalid JSON after the signature is verified", async () => {
  const response = await handleGitHubWebhook(createRequest("not-json"), {
    GITHUB_WEBHOOK_SECRET: secret
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_json" });
});

test("rejects oversized payloads before reading the body", async () => {
  const response = await handleGitHubWebhook(
    createRequest(payload, { "content-length": String(25 * 1024 * 1024 + 1) }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "payload_too_large" });
});

test("accepts but marks an unsubscribed event as unhandled", async () => {
  const response = await handleGitHubWebhook(
    createRequest(payload, { "x-github-event": "branch_protection_rule" }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );

  assert.equal(response.status, 202);
  assert.equal((await response.json()).handled, false);
});

test("requires POST requests with GitHub delivery headers", async () => {
  const methodResponse = await handleGitHubWebhook(
    new Request("https://example.com/webhooks/github", { method: "GET" }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );
  assert.equal(methodResponse.status, 405);
  assert.equal(methodResponse.headers.get("allow"), "POST");

  const headersResponse = await handleGitHubWebhook(
    new Request("https://example.com/webhooks/github", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload
    }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );
  assert.equal(headersResponse.status, 400);
});

function createRequest(body, overrides = {}) {
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  const headers = {
    "content-type": "application/json",
    "x-github-delivery": "delivery-123",
    "x-github-event": "pull_request",
    "x-hub-signature-256": `sha256=${signature}`,
    ...overrides
  };

  return new Request("https://example.com/webhooks/github", {
    method: "POST",
    headers,
    body
  });
}

function createMultiIssuePayload() {
  return JSON.stringify({
    action: "opened",
    installation: { id: 222333444 },
    repository: {
      id: 987654,
      full_name: "example-org/example-repo",
      name: "example-repo",
      owner: { login: "example-org" }
    },
    pull_request: {
      id: 777888,
      number: 73,
      body: "Fixes #42 and resolves example-org/example-repo#57.",
      user: { id: 12345, login: "octocat" }
    }
  });
}

function createDatabase(firstResults) {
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
          return {
            success: true,
            results: [],
            meta: {
              changes: 1,
              duration: 0,
              last_row_id: 1,
              changed_db: true,
              rows_read: 0,
              rows_written: 1,
              size_after: 0
            }
          };
        }
      };

      database.statements.push(statement);
      return statement;
    }
  };

  return database;
}

function createKv(entries = []) {
  const values = new Map(entries);

  return {
    values,
    async get(key) {
      return values.get(key) ?? null;
    },
    async put(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    }
  };
}
