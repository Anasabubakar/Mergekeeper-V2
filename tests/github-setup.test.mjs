import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { handleGitHubSetup } from "../src/github/setup.ts";

const state = "A".repeat(43);
const installationId = 222333444;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs1" },
  publicKeyEncoding: { format: "pem", type: "spki" }
});
const maintainer = {
  id: 7,
  telegram_user_id: 812345678,
  allowlisted_email: null,
  ai_base_url: null,
  ai_model: null,
  ai_api_key_ciphertext: null,
  ai_api_key_nonce: null,
  ai_api_key_version: null,
  created_at: "2026-08-16 12:00:00",
  updated_at: "2026-08-16 12:00:00"
};
const installation = {
  maintainer_id: 7,
  id: 9,
  github_installation_id: installationId,
  github_account_id: 12345,
  github_account_login: "example-org",
  github_account_type: "Organization",
  active: 1,
  created_at: "2026-08-16 12:00:00",
  updated_at: "2026-08-16 12:00:00"
};
const env = {
  DB: createDatabase(),
  GITHUB_APP_ID: "4355710",
  GITHUB_APP_PRIVATE_KEY: privateKey,
  TELEGRAM_BOT_TOKEN: "1234567890:test-token",
  TELEGRAM_BOT_USERNAME: "MergeKeeperBot"
};

test("consumes a setup state, records the installation, and notifies Telegram", async () => {
  const database = createDatabase({
    firstResults: [
      { maintainer_id: 7, expires_at: "2026-08-16T12:10:00.000Z" },
      maintainer
    ],
    batchResults: [
      [
        result({ changes: 1 }),
        result({ changes: 1 }),
        result({ results: [installation] })
      ]
    ]
  });
  const messages = [];
  const response = await handleGitHubSetup(
    createRequest(),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      githubFetcher: createGitHubFetcher(),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "GitHub connected. Return to Telegram to continue.");
  assert.deepEqual(messages[0], {
    chat_id: 812345678,
    text: "GitHub connected\nRepositories: 1\nReturn to @MergeKeeperBot."
  });
  assert.equal(database.batches[0].length, 3);
  assert.equal(database.batches[1].length, 2);
  assert.deepEqual(database.statements.at(-2).bindings, [7, installationId]);
});

test("rejects an expired or already-consumed setup state", async () => {
  const database = createDatabase({ firstResults: [null] });
  const response = await handleGitHubSetup(createRequest(), { ...env, DB: database }, {
    now: new Date("2026-08-16T12:00:00.000Z"),
    githubFetcher: async () => {
      throw new Error("GitHub should not be called for an invalid state");
    }
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_or_expired_state" });
  assert.equal(database.batches.length, 0);
});

test("requires all GitHub setup parameters", async () => {
  const response = await handleGitHubSetup(
    new Request(`https://example.com/github/setup?state=${state}`, { method: "GET" }),
    env
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "missing_setup_parameters" });
});

test("rejects malformed setup state before database or GitHub access", async () => {
  const response = await handleGitHubSetup(
    new Request(
      `https://example.com/github/setup?state=bad&installation_id=${installationId}&setup_action=install`,
      { method: "GET" }
    ),
    env
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_setup_parameters" });
});

test("does not consume a state for an installation request awaiting approval", async () => {
  const response = await handleGitHubSetup(
    new Request(
      `https://example.com/github/setup?state=${state}&installation_id=${installationId}&setup_action=request`,
      { method: "GET" }
    ),
    env
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "unsupported_setup_action" });
});

test("requires a GET callback", async () => {
  const response = await handleGitHubSetup(createRequest({ method: "POST" }), env);

  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET");
});

function createRequest({ method = "GET" } = {}) {
  return new Request(
    `https://example.com/github/setup?state=${state}&installation_id=${installationId}&setup_action=install`,
    { method }
  );
}

function createTelegramFetcher(messages) {
  return async (_input, init) => {
    messages.push(JSON.parse(init.body));
    return Response.json({ ok: true, result: { message_id: messages.length } });
  };
}

function createGitHubFetcher() {
  return async (input) => {
    const url = new URL(input);

    if (url.pathname.endsWith("/access_tokens")) {
      return Response.json({
        token: "installation-token",
        expires_at: "2026-08-16T13:00:00.000Z"
      });
    }

    if (url.pathname === "/installation/repositories") {
      return Response.json({
        repositories: [
          {
            id: 987654,
            name: "example-repo",
            full_name: "example-org/example-repo",
            owner: { login: "example-org" }
          }
        ]
      });
    }

    return Response.json({
      id: installationId,
      account: {
        id: 12345,
        login: "example-org",
        type: "Organization"
      }
    });
  };
}

function createDatabase({ firstResults = [], batchResults = [] } = {}) {
  const database = {
    statements: [],
    batches: [],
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
        }
      };
      database.statements.push(statement);
      return statement;
    },
    async batch(statements) {
      database.batches.push(statements);
      return batchResults.shift() ?? [];
    }
  };
  return database;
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
