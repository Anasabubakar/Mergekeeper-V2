import assert from "node:assert/strict";
import test from "node:test";

import {
  clearTelegramInputSession,
  getTelegramInputSession,
  startRepositoryGuidanceInput
} from "../src/db/telegram-input.ts";

const sessionRow = {
  maintainer_id: 7,
  repo_id: 19,
  input_kind: "repository_guidance",
  full_name: "example-org/example-repo"
};

test("starts a tenant-scoped repository guidance input session", async () => {
  const database = createDatabase({ firstResults: [sessionRow] });

  const session = await startRepositoryGuidanceInput(database, 7, 19);

  assert.deepEqual(session, {
    maintainerId: 7,
    repositoryId: 19,
    repositoryFullName: "example-org/example-repo",
    inputKind: "repository_guidance"
  });
  assert.deepEqual(database.statements[0].bindings, [7, 19, 7]);
  assert.match(database.statements[0].sql, /maintainer_id = \?/);
  assert.deepEqual(database.statements[1].bindings, [7]);
});

test("returns null when no active tenant-scoped input session exists", async () => {
  const database = createDatabase();

  assert.equal(await getTelegramInputSession(database, 7), null);
  assert.deepEqual(database.statements[0].bindings, [7]);
  assert.match(database.statements[0].sql, /r\.maintainer_id = s\.maintainer_id/);
  assert.match(database.statements[0].sql, /r\.active = 1/);
});

test("clears only the maintainer's input session", async () => {
  const database = createDatabase();

  await clearTelegramInputSession(database, 7);

  assert.deepEqual(database.statements[0].bindings, [7]);
  assert.match(database.statements[0].sql, /WHERE maintainer_id = \?/);
});

function createDatabase({ firstResults = [] } = {}) {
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
          return { success: true };
        }
      };
      database.statements.push(statement);
      return statement;
    }
  };
  return database;
}
