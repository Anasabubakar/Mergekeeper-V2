import assert from "node:assert/strict";
import test from "node:test";

import {
  claimMaintainerInvite,
  completeGitHubConnection,
  createGitHubConnectionState,
  createMaintainerInvite,
  findActiveInstallationOwner,
  findActiveGitHubConnectionState,
  findInstallationByGitHubId,
  findMaintainerByTelegramUserId,
  setMaintainerAgentEnabled
} from "../src/db/onboarding.ts";

const now = new Date("2026-08-16T12:00:00.000Z");

test("creates a 24-hour invite while storing only its hash", async () => {
  const database = createDatabase();
  const invite = await createMaintainerInvite(database, 1, now);

  assert.match(invite.token, /^[A-Za-z0-9_-]{43}$/);
  assert.match(invite.tokenHash, /^[a-f0-9]{64}$/);
  assert.equal(invite.expiresAt, "2026-08-17T12:00:00.000Z");
  assert.equal(database.statements.length, 1);
  assert.equal(database.statements[0].bindings[0], invite.tokenHash);
  assert.equal(database.statements[0].bindings.includes(invite.token), false);
});

test("claims an invite and returns the tenant maintainer", async () => {
  const database = createDatabase({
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
              agent_enabled: 1,
              maintainer_created_at: "2026-08-16 12:00:00",
              maintainer_updated_at: "2026-08-16 12:00:00",
              token_hash: "a".repeat(64),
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

  const claimed = await claimMaintainerInvite(
    database,
    "A".repeat(43),
    812345678,
    now
  );

  assert.equal(claimed?.maintainer.id, 7);
  assert.equal(claimed?.maintainer.telegram_user_id, 812345678);
  assert.equal(claimed?.invite.claimed_by_maintainer_id, 7);
  assert.equal(database.batches.length, 1);
  assert.equal(database.batches[0].length, 3);
  assert.deepEqual(database.batches[0][0].bindings, [
    812345678,
    database.batches[0][1].bindings[2],
    "2026-08-16T12:00:00.000Z"
  ]);
});

test("returns null when an invite was expired or already claimed", async () => {
  const database = createDatabase({
    batchResults: [
      [result({ changes: 0 }), result({ changes: 0 }), result({ results: [] })]
    ]
  });

  const claimed = await claimMaintainerInvite(
    database,
    "B".repeat(43),
    812345678,
    now
  );

  assert.equal(claimed, null);
  assert.match(database.batches[0][0].sql, /WHERE EXISTS/);
});

test("creates a 10-minute single-use GitHub connection state", async () => {
  const database = createDatabase();
  const state = await createGitHubConnectionState(database, 7, now);

  assert.match(state.token, /^[A-Za-z0-9_-]{43}$/);
  assert.match(state.tokenHash, /^[a-f0-9]{64}$/);
  assert.equal(state.expiresAt, "2026-08-16T12:10:00.000Z");
  assert.equal(database.statements[0].bindings[0], state.tokenHash);
  assert.equal(database.statements[0].bindings.includes(state.token), false);
});

test("finds an active connection state by its hash", async () => {
  const database = createDatabase({
    firstResults: [{ maintainer_id: 7, expires_at: "2026-08-16T12:10:00.000Z" }]
  });

  const active = await findActiveGitHubConnectionState(database, "E".repeat(43), now);

  assert.deepEqual(active, {
    maintainerId: 7,
    expiresAt: "2026-08-16T12:10:00.000Z"
  });
  assert.match(database.statements[0].bindings[0], /^[a-f0-9]{64}$/);
  assert.notEqual(database.statements[0].bindings[0], "E".repeat(43));
  assert.equal(database.statements[0].bindings[1], "2026-08-16T12:00:00.000Z");
});

test("atomically records an installation and consumes its state", async () => {
  const database = createDatabase({
    batchResults: [
      [
        result({ changes: 1 }),
        result({ changes: 1 }),
        result({
          results: [
            {
              maintainer_id: 7,
              id: 9,
              github_installation_id: 222333444,
              github_account_id: 12345,
              github_account_login: "example-org",
              github_account_type: "Organization",
              active: 1,
              created_at: "2026-08-16 12:00:00",
              updated_at: "2026-08-16 12:00:00"
            }
          ]
        })
      ]
    ]
  });

  const connected = await completeGitHubConnection(
    database,
    "C".repeat(43),
    {
      installationId: 222333444,
      accountId: 12345,
      accountLogin: "example-org",
      accountType: "Organization"
    },
    now
  );

  assert.equal(connected?.maintainerId, 7);
  assert.equal(connected?.installation.github_installation_id, 222333444);
  assert.equal(connected?.installation.github_account_login, "example-org");
  assert.equal(database.batches[0].length, 3);
});

test("does not connect an installation through an invalid state", async () => {
  const database = createDatabase({
    batchResults: [
      [result({ changes: 0 }), result({ changes: 0 }), result({ results: [] })]
    ]
  });

  const connected = await completeGitHubConnection(
    database,
    "D".repeat(43),
    { installationId: 222333444 },
    now
  );

  assert.equal(connected, null);
});

test("scopes maintainer and installation lookups", async () => {
  const maintainer = {
    id: 7,
    telegram_user_id: 812345678,
    allowlisted_email: null,
    ai_base_url: null,
    ai_model: null,
    ai_api_key_ciphertext: null,
    ai_api_key_nonce: null,
    ai_api_key_version: null,
    agent_enabled: 1,
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
  const installation = {
    id: 9,
    maintainer_id: 7,
    github_installation_id: 222333444,
    github_account_id: 12345,
    github_account_login: "example-org",
    github_account_type: "Organization",
    active: 1,
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
  const database = createDatabase({ firstResults: [maintainer, installation] });

  assert.deepEqual(await findMaintainerByTelegramUserId(database, 812345678), maintainer);
  assert.deepEqual(await findInstallationByGitHubId(database, 7, 222333444), installation);
  assert.deepEqual(database.statements[0].bindings, [812345678]);
  assert.deepEqual(database.statements[1].bindings, [7, 222333444]);
});

test("finds the active maintainer and Telegram owner for a GitHub installation", async () => {
  const database = createDatabase({
    firstResults: [
      {
        maintainer_id: 7,
        telegram_user_id: 812345678,
        github_installation_id: 222333444
      }
    ]
  });

  assert.deepEqual(await findActiveInstallationOwner(database, 222333444), {
    maintainerId: 7,
    telegramUserId: 812345678,
    installationId: 222333444
  });
  assert.deepEqual(database.statements[0].bindings, [222333444]);
  assert.match(database.statements[0].sql, /gi\.active = 1/);
  assert.match(database.statements[0].sql, /m\.agent_enabled = 1/);
});

test("toggles the maintainer agent_enabled flag", async () => {
  const database = createDatabase({});

  await setMaintainerAgentEnabled(database, 7, false);

  assert.match(database.statements[0].sql, /UPDATE maintainers/);
  assert.match(database.statements[0].sql, /SET agent_enabled = \?/);
  assert.deepEqual(database.statements[0].bindings, [0, 7]);
});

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
        },
        async run() {
          return result({ changes: 1 });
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
