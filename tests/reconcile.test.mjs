import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { reconcilePendingWork } from "../src/review/reconcile.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs1" },
  publicKeyEncoding: { format: "pem", type: "spki" }
});

const env = {
  GITHUB_APP_ID: "4355710",
  GITHUB_APP_PRIVATE_KEY: privateKey,
  TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
};

test("does nothing and calls no GitHub API when there is no outstanding work", async () => {
  let githubCalls = 0;
  const summary = await reconcilePendingWork(
    { ...env, DB: createDatabase({}) },
    {
      githubFetcher: async () => {
        githubCalls += 1;
        return Response.json({});
      }
    }
  );

  assert.deepEqual(summary, { resumedIntents: 0, recheckedPullRequests: 0 });
  assert.equal(githubCalls, 0);
});

test("merges a queued PR whose CI webhook never arrived", async () => {
  // The reported failure: MergeKeeper approved a PR, CI was still running, CI later went
  // green - and nothing came back for it. The sweep is what closes that hole.
  const github = [];
  const summary = await reconcilePendingWork(
    {
      ...env,
      DB: createDatabase({
        pendingRepositories: [{
          maintainer_id: 1,
          repo_id: 19,
          github_repository_id: 987654,
          telegram_user_id: 6276900263
        }],
        pendingIntents: [mergeIntent()]
      })
    },
    { githubFetcher: githubFetcher(github), telegramFetcher: async () => Response.json({ ok: true, result: { message_id: 1 } }) }
  );

  assert.equal(summary.resumedIntents, 1);
  assert.equal(github.some((request) => request.url.endsWith("/merge")), true);
});

test("skips maintainers who switched the agent off", async () => {
  // agent_enabled = 0 filters the rows out in SQL, so /off really does stop all work.
  const database = createDatabase({});
  await reconcilePendingWork({ ...env, DB: database }, {});

  const intentQuery = database.statements.find((statement) => statement.sql.includes("FROM merge_intents"));
  assert.match(intentQuery.sql, /m\.agent_enabled = 1/);
  const stalledQuery = database.statements.find((statement) => statement.sql.includes("FROM pr_events"));
  assert.match(stalledQuery.sql, /m\.agent_enabled = 1/);
  assert.match(stalledQuery.sql, /p\.status = 'awaiting_ci'/);
});

function mergeIntent(overrides = {}) {
  return {
    id: 11,
    maintainer_id: 1,
    repo_id: 19,
    pr_number: 535,
    github_pull_request_id: 777888,
    review_override: 1,
    merge_method: "squash",
    state: "pending",
    waiting_on: "ci",
    attempts: 0,
    branch_updates: 0,
    last_head_sha: "abc123",
    last_error: null,
    chat_id: 6276900263,
    batch_started_at_ms: 0,
    requested_at: "2026-08-26T11:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    updated_at: "2026-08-26T11:00:00.000Z",
    ...overrides
  };
}

function repositoryRow() {
  return {
    id: 19,
    maintainer_id: 1,
    github_repository_id: 987654,
    github_installation_id: 222333444,
    owner: "TrusTrove",
    name: "TrusTrove-contract",
    full_name: "TrusTrove/TrusTrove-contract",
    merge_permission: 1,
    merge_method: "squash",
    review_strictness: "standard",
    custom_guidance: null,
    connected_mcp_json: "[]",
    active: 1,
    dependency_bot_auto: 0,
    created_at: "2026-08-26",
    updated_at: "2026-08-26"
  };
}

function githubFetcher(captured) {
  return async (input, init) => {
    const request = new Request(input, init);
    captured.push(request);

    if (request.url.endsWith("/access_tokens")) {
      return Response.json({ token: "ghs_token", expires_at: "2099-01-01T00:00:00Z" }, { status: 201 });
    }
    if (/\/pulls\/\d+$/.test(request.url)) {
      return Response.json({
        state: "open",
        draft: false,
        head: { sha: "abc123" },
        base: { ref: "main" },
        mergeable: true,
        mergeable_state: "clean"
      });
    }
    if (request.url.includes("/check-runs")) {
      return Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] });
    }
    if (request.url.includes("/status?")) {
      return Response.json({ state: "success", total_count: 0, statuses: [] });
    }
    if (request.url.endsWith("/reviews")) {
      return Response.json({ id: 1, state: "APPROVED", html_url: "https://github.com/x/y/pull/1" });
    }
    if (request.url.endsWith("/merge")) {
      return Response.json({ merged: true, message: "Pull Request successfully merged", sha: "merge1" });
    }
    if (request.url.includes("/comments?per_page=100")) return Response.json([]);
    if (request.url.includes("/comments")) {
      return Response.json({ id: 1, html_url: "https://github.com/x/y/pull/1#issuecomment-1" });
    }
    throw new Error("Unexpected GitHub request: " + request.url);
  };
}

function createDatabase({ pendingRepositories = [], pendingIntents = [], stalled = [] } = {}) {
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
          if (sql.includes("FROM repos")) return repositoryRow();
          if (sql.includes("FROM pull_request_controls")) return null;
          return null;
        },
        async all() {
          if (sql.includes("DISTINCT mi.maintainer_id")) {
            return { success: true, results: pendingRepositories, meta: meta(0) };
          }
          if (sql.includes("FROM merge_intents")) {
            return { success: true, results: pendingIntents, meta: meta(0) };
          }
          if (sql.includes("FROM pr_events")) {
            return { success: true, results: stalled, meta: meta(0) };
          }
          return { success: true, results: [], meta: meta(0) };
        },
        async run() {
          return { success: true, results: [], meta: meta(1) };
        }
      };
      database.statements.push(statement);
      return statement;
    }
  };
  return database;
}

function meta(changes) {
  return {
    changes,
    duration: 0,
    last_row_id: 1,
    changed_db: changes > 0,
    rows_read: 0,
    rows_written: changes,
    size_after: 0
  };
}
