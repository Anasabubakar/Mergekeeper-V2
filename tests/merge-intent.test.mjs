import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { resumeMergeIntent } from "../src/review/merge-intent-resume.ts";
import { kickPendingMergeIntents } from "../src/review/merge-intent.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs1" },
  publicKeyEncoding: { format: "pem", type: "spki" }
});

const NOW = new Date("2026-08-26T12:00:00.000Z");

test("resumes a queued merge when CI reports, even though the PR has no linked issue", async () => {
  const database = createDatabase();
  const telegram = [];
  const github = [];

  const outcome = await resumeMergeIntent({
    database,
    maintainerId: 1,
    repository: repositoryRow(),
    intent: mergeIntent(),
    telegramToken: "123:test",
    githubAppId: "4355710",
    githubPrivateKey: privateKey,
    githubFetcher: githubFetcher(github, { mergeableState: "clean" }),
    telegramFetcher: telegramFetcher(telegram),
    now: NOW
  });

  assert.equal(outcome, "merged");
  assert.equal(github.some((request) => request.url.endsWith("/merge")), true);
  assert.match(telegram.map((message) => message.text).join("\n"), /Resumed automatically after CI passed/);
});

test("stays silent when the merge is deferred again", async () => {
  // The regression that produced four identical Telegram escalations for one PR: a
  // deferral is progress, so it must not notify.
  const database = createDatabase();
  const telegram = [];
  const github = [];

  const outcome = await resumeMergeIntent({
    database,
    maintainerId: 1,
    repository: repositoryRow(),
    intent: mergeIntent(),
    telegramToken: "123:test",
    githubAppId: "4355710",
    githubPrivateKey: privateKey,
    githubFetcher: githubFetcher(github, { mergeableState: "behind" }),
    telegramFetcher: telegramFetcher(telegram),
    now: NOW
  });

  assert.equal(outcome, "waiting");
  assert.equal(telegram.length, 0);
  // It tries the merge first, and only refreshes once GitHub rejects it as stale.
  assert.equal(github.some((request) => request.url.endsWith("/merge")), true);
  assert.equal(github.some((request) => request.url.endsWith("/update-branch")), true);
});

test("collapses the webhook burst a single commit produces into one attempt", async () => {
  const database = createDatabase();
  const github = [];

  const outcome = await resumeMergeIntent({
    database,
    maintainerId: 1,
    repository: repositoryRow(),
    // updated_at only 5s ago: check_run/check_suite/workflow_run all fire together.
    intent: mergeIntent({ updated_at: new Date(NOW.getTime() - 5_000).toISOString() }),
    telegramToken: "123:test",
    githubAppId: "4355710",
    githubPrivateKey: privateKey,
    githubFetcher: githubFetcher(github, { mergeableState: "clean" }),
    telegramFetcher: telegramFetcher([]),
    now: NOW
  });

  assert.equal(outcome, "skipped");
  assert.equal(github.length, 0);
});

test("expires an intent instead of retrying forever", async () => {
  const database = createDatabase();

  const outcome = await resumeMergeIntent({
    database,
    maintainerId: 1,
    repository: repositoryRow(),
    intent: mergeIntent({ expires_at: new Date(NOW.getTime() - 1_000).toISOString() }),
    telegramToken: "123:test",
    githubAppId: "4355710",
    githubPrivateKey: privateKey,
    githubFetcher: githubFetcher([], { mergeableState: "clean" }),
    telegramFetcher: telegramFetcher([]),
    now: NOW
  });

  assert.equal(outcome, "settled");
  const settle = database.statements.find((statement) => statement.sql.includes("SET state = ?"));
  assert.equal(settle.bindings[0], "expired");
});

test("abandons an intent after the attempt cap and says so exactly once", async () => {
  const database = createDatabase();
  const telegram = [];

  const outcome = await resumeMergeIntent({
    database,
    maintainerId: 1,
    repository: repositoryRow(),
    intent: mergeIntent({ attempts: 6 }),
    telegramToken: "123:test",
    githubAppId: "4355710",
    githubPrivateKey: privateKey,
    githubFetcher: githubFetcher([], { mergeableState: "clean" }),
    telegramFetcher: telegramFetcher(telegram),
    now: NOW
  });

  assert.equal(outcome, "settled");
  assert.equal(telegram.length, 1);
  assert.match(telegram[0].text, /Gave up/);
});

test("stops retrying a ruleset rejection that no override can bypass", async () => {
  const database = createDatabase();
  const telegram = [];

  const outcome = await resumeMergeIntent({
    database,
    maintainerId: 1,
    repository: repositoryRow(),
    intent: mergeIntent(),
    telegramToken: "123:test",
    githubAppId: "4355710",
    githubPrivateKey: privateKey,
    githubFetcher: githubFetcher([], { mergeableState: "clean", mergeStatus: 403 }),
    telegramFetcher: telegramFetcher(telegram),
    now: NOW
  });

  assert.equal(outcome, "settled");
  const settle = database.statements.find((statement) => statement.sql.includes("SET state = ?"));
  assert.equal(settle.bindings[0], "failed");
  assert.match(telegram.map((message) => message.text).join("\n"), /Dropped/);
});

test("cancels a queued merge that the maintainer put on hold", async () => {
  const database = createDatabase({ hold: 1 });

  const outcome = await resumeMergeIntent({
    database,
    maintainerId: 1,
    repository: repositoryRow(),
    intent: mergeIntent(),
    telegramToken: "123:test",
    githubAppId: "4355710",
    githubPrivateKey: privateKey,
    githubFetcher: githubFetcher([], { mergeableState: "clean" }),
    telegramFetcher: telegramFetcher([]),
    now: NOW
  });

  assert.equal(outcome, "settled");
  const settle = database.statements.find((statement) => statement.sql.includes("SET state = ?"));
  assert.equal(settle.bindings[0], "cancelled");
});

test("refreshes the branches of PRs left stale by a merge", async () => {
  // The cascade: merging one PR under a strict up-to-date ruleset invalidates the rest.
  const database = createDatabase({ pendingIntents: [mergeIntent({ pr_number: 536 }), mergeIntent({ pr_number: 537 })] });
  const github = [];

  await kickPendingMergeIntents({
    database,
    maintainerId: 1,
    repository: repositoryRow(),
    excludePrNumber: 535,
    installationToken: "ghs_token",
    telegramToken: "123:test",
    chatIdFallback: 6276900263,
    githubFetcher: githubFetcher(github, { mergeableState: "behind" }),
    telegramFetcher: telegramFetcher([]),
    // Pinned to the fixture's clock: reading the wall clock here made this test start
    // failing once real time passed the intents' hardcoded expiry.
    now: NOW
  });

  const updated = github.filter((request) => request.url.endsWith("/update-branch")).map((request) => request.url);
  assert.equal(updated.length, 2);
  assert.equal(updated.some((url) => url.includes("/pulls/536/")), true);
  assert.equal(updated.some((url) => url.includes("/pulls/537/")), true);
  assert.equal(github.some((request) => request.url.endsWith("/merge")), false);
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

function githubFetcher(captured, { mergeableState, mergeStatus = 200 } = {}) {
  return async (input, init) => {
    const request = new Request(input, init);
    captured.push?.(request);

    if (request.url.endsWith("/access_tokens")) {
      return Response.json({ token: "ghs_token", expires_at: "2026-08-26T13:00:00Z" }, { status: 201 });
    }
    if (request.url.endsWith("/update-branch")) {
      return Response.json({ message: "Updating pull request branch." }, { status: 202 });
    }
    if (/\/pulls\/\d+$/.test(request.url)) {
      return Response.json({
        state: "open",
        draft: false,
        head: { sha: "abc123" },
        base: { ref: "main" },
        mergeable: true,
        mergeable_state: mergeableState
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
      if (mergeStatus !== 200) {
        return Response.json({ message: "Resource not accessible by integration" }, { status: mergeStatus });
      }
      // A repository that requires up-to-date branches rejects a stale merge like this.
      if (mergeableState === "behind") {
        return Response.json(
          { message: "Repository rule violations found\n\nRequired status check \"build-and-test\" is expected." },
          { status: 405 }
        );
      }
      return Response.json({ merged: true, message: "Pull Request successfully merged", sha: "merge1" });
    }
    if (request.url.includes("/comments?per_page=100")) return Response.json([]);
    if (request.url.includes("/comments")) {
      return Response.json({ id: 1, html_url: "https://github.com/x/y/pull/1#issuecomment-1" });
    }
    throw new Error("Unexpected GitHub request: " + request.url);
  };
}

function telegramFetcher(captured) {
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/sendChatAction")) {
      return Response.json({ ok: true, result: true });
    }
    captured.push(await request.json());
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
}

function createDatabase({ hold = 0, pendingIntents = [] } = {}) {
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
          if (sql.includes("FROM telegram_batch_controls")) return null;
          if (sql.includes("FROM pull_request_controls")) return { hold };
          if (sql.includes("FROM merge_intents")) return null;
          if (sql.includes("FROM repos")) return repositoryRow();
          if (sql.includes("FROM pr_events")) return null;
          return null;
        },
        async all() {
          if (sql.includes("FROM merge_intents")) {
            return { success: true, results: pendingIntents, meta: meta(0) };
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
