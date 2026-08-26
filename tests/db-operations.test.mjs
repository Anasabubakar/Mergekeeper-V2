import assert from "node:assert/strict";
import test from "node:test";

import {
  addAgentMemory,
  claimMergeIntentAttempt,
  claimPullRequestDecision,
  claimTelegramNotification,
  completePullRequestDecision,
  deactivateInstallationRepositories,
  findIssueControl,
  findIssueAssignment,
  findPullRequestControl,
  findPullRequestEvent,
  findPullRequestEventByNumber,
  findPullRequestEventByHeadSha,
  findRepositoryByFullName,
  listActiveRepositories,
  listAgentMemory,
  listMaintainerAgentMemory,
  updateRepositoryConfig,
  updatePullRequestCiStatus,
  synchronizeInstallationRepositories,
  upsertIssueAssignment,
  upsertIssueControl,
  upsertAgentMemory,
  upsertPullRequestHold,
  upsertPullRequestEvent,
  upsertRepository
} from "../src/db/operations.ts";

const repository = {
  id: 4,
  maintainer_id: 1,
  github_repository_id: 987654,
  github_installation_id: 154187830,
  owner: "K1NGD4VID",
  name: "Mergekeeper-V2",
  full_name: "K1NGD4VID/Mergekeeper-V2",
  merge_permission: 0,
  merge_method: "squash",
  review_strictness: null,
  custom_guidance: null,
  connected_mcp_json: "[]",
  active: 1,
  created_at: "2026-08-16 12:00:00",
  updated_at: "2026-08-16 12:00:00"
};

test("upserts repository metadata without overwriting maintainer config", async () => {
  const database = createDatabase({ firstResults: [repository] });

  const result = await upsertRepository(database, 1, {
    repositoryId: 987654,
    installationId: 154187830,
    owner: "K1NGD4VID",
    name: "Mergekeeper-V2",
    fullName: "K1NGD4VID/Mergekeeper-V2"
  });

  assert.deepEqual(result, repository);
  assert.equal(database.statements[0].sql.includes("merge_permission ="), false);
  assert.deepEqual(database.statements[0].bindings, [
    1,
    987654,
    154187830,
    "K1NGD4VID",
    "Mergekeeper-V2",
    "K1NGD4VID/Mergekeeper-V2"
  ]);
  assert.deepEqual(database.statements[1].bindings, [1, 987654]);
});

test("updates repository review and merge settings within a maintainer scope", async () => {
  const configured = {
    ...repository,
    merge_permission: 1,
    merge_method: "merge",
    review_strictness: "strict",
    custom_guidance: "Require regression tests"
  };
  const database = createDatabase({ firstResults: [configured] });

  const result = await updateRepositoryConfig(database, 1, 987654, {
    mergePermission: true,
    mergeMethod: "merge",
    reviewStrictness: "strict",
    customGuidance: "Require regression tests"
  });

  assert.deepEqual(result, configured);
  assert.deepEqual(database.statements[0].bindings, [
    1,
    "merge",
    "strict",
    "Require regression tests",
    null,
    1,
    987654
  ]);
});

test("rejects unsupported repository merge methods", async () => {
  const database = createDatabase();

  await assert.rejects(
    updateRepositoryConfig(database, 1, 987654, {
      mergePermission: true,
      mergeMethod: "rebase",
      reviewStrictness: "standard",
      customGuidance: null
    }),
    /squash or merge/
  );
  assert.equal(database.statements.length, 0);
});

test("rejects unsupported repository review strictness", async () => {
  const database = createDatabase();

  await assert.rejects(
    updateRepositoryConfig(database, 1, 987654, {
      mergePermission: false,
      mergeMethod: "squash",
      reviewStrictness: "relaxed",
      customGuidance: null
    }),
    /standard or strict/
  );
  assert.equal(database.statements.length, 0);
});

test("uses tenant scope when finding a repository by full name", async () => {
  const database = createDatabase({ firstResults: [repository] });

  assert.deepEqual(
    await findRepositoryByFullName(database, 1, "K1NGD4VID/Mergekeeper-V2"),
    repository
  );
  assert.deepEqual(database.statements[0].bindings, [1, "K1NGD4VID/Mergekeeper-V2"]);
});

test("lists active repositories in a stable tenant-scoped order", async () => {
  const database = createDatabase({ allResults: [result({ results: [repository] })] });

  assert.deepEqual(await listActiveRepositories(database, 1), [repository]);
  assert.deepEqual(database.statements[0].bindings, [1]);
  assert.match(database.statements[0].sql, /active = 1/);
  assert.match(database.statements[0].sql, /ORDER BY full_name/);
});

test("synchronizes an installation repository inventory without overwriting settings", async () => {
  const database = createDatabase();

  await synchronizeInstallationRepositories(database, 1, 154187830, [
    {
      repositoryId: 987654,
      installationId: 154187830,
      owner: "K1NGD4VID",
      name: "Mergekeeper-V2",
      fullName: "K1NGD4VID/Mergekeeper-V2"
    }
  ]);

  assert.equal(database.batches.length, 1);
  assert.equal(database.batches[0].length, 2);
  assert.deepEqual(database.statements[0].bindings, [1, 154187830]);
  assert.equal(database.statements[1].sql.includes("merge_permission ="), false);
  assert.deepEqual(database.statements[1].bindings, [
    1,
    987654,
    154187830,
    "K1NGD4VID",
    "Mergekeeper-V2",
    "K1NGD4VID/Mergekeeper-V2"
  ]);
});

test("deactivates only removed repositories from the maintainer installation", async () => {
  const database = createDatabase();

  await deactivateInstallationRepositories(database, 1, 154187830, [987654, 876543]);

  assert.equal(database.batches.length, 1);
  assert.equal(database.batches[0].length, 2);
  assert.deepEqual(database.statements[0].bindings, [1, 154187830, 987654]);
  assert.deepEqual(database.statements[1].bindings, [1, 154187830, 876543]);
});

test("rejects mismatched or duplicate installation repository inventory", async () => {
  const database = createDatabase();
  const input = {
    repositoryId: 987654,
    installationId: 999,
    owner: "K1NGD4VID",
    name: "Mergekeeper-V2",
    fullName: "K1NGD4VID/Mergekeeper-V2"
  };

  await assert.rejects(
    synchronizeInstallationRepositories(database, 1, 154187830, [input]),
    /must match/
  );
  await assert.rejects(
    deactivateInstallationRepositories(database, 1, 154187830, [987654, 987654]),
    /duplicates/
  );
  assert.equal(database.statements.length, 0);
});

test("upserts and reads Telegram assignment memory by tenant and repo", async () => {
  const assignment = {
    id: 11,
    maintainer_id: 1,
    repo_id: 4,
    github_issue_id: 456789,
    issue_number: 42,
    assignee_handle: "contributor",
    assignee_github_id: 8765,
    source: "telegram",
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
  const database = createDatabase({ firstResults: [assignment, assignment] });

  assert.deepEqual(
    await upsertIssueAssignment(database, 1, 4, {
      githubIssueId: 456789,
      issueNumber: 42,
      assigneeHandle: "contributor",
      assigneeGitHubId: 8765
    }),
    assignment
  );
  assert.deepEqual(await findIssueAssignment(database, 1, 4, 42), assignment);
  assert.deepEqual(database.statements[0].bindings, [
    1,
    4,
    456789,
    42,
    "contributor",
    8765
  ]);
  assert.deepEqual(database.statements[2].bindings, [1, 4, 42]);
});

test("persists issue scope and priority controls without clearing unrelated values", async () => {
  const control = {
    maintainer_id: 1,
    repo_id: 4,
    issue_number: 42,
    scope_note: "Only update the D1 adapter.",
    priority: 1,
    created_at: "2026-08-18 12:00:00",
    updated_at: "2026-08-18 12:00:00"
  };
  const database = createDatabase({ firstResults: [control, control] });

  assert.deepEqual(
    await upsertIssueControl(database, 1, 4, 42, { scopeNote: control.scope_note }),
    control
  );
  assert.deepEqual(await findIssueControl(database, 1, 4, 42), control);
  assert.deepEqual(database.statements[0].bindings, [1, 4, 42, control.scope_note, null, null]);
});

test("persists PR holds and finds review state by PR number", async () => {
  const control = {
    maintainer_id: 1,
    repo_id: 4,
    pr_number: 31,
    hold: 1,
    created_at: "2026-08-18 12:00:00",
    updated_at: "2026-08-18 12:00:00"
  };
  const event = {
    id: 15,
    maintainer_id: 1,
    repo_id: 4,
    github_pull_request_id: 777888,
    pr_number: 31,
    linked_issue_id: 456789,
    linked_issue_number: 42,
    opener_handle: "contributor",
    opener_github_id: 8765,
    status: "held",
    ci_status: null,
    scope_check_result: "pending",
    review_summary: "Review and merge are paused by the maintainer.",
    assignment_status: "assigned_match",
    last_reviewed_head_sha: null,
    last_delivery_id: "delivery-1",
    created_at: "2026-08-18 12:00:00",
    updated_at: "2026-08-18 12:00:00"
  };
  const database = createDatabase({ firstResults: [control, control, event] });

  assert.deepEqual(await upsertPullRequestHold(database, 1, 4, 31, true), control);
  assert.deepEqual(await findPullRequestControl(database, 1, 4, 31), control);
  assert.deepEqual(await findPullRequestEventByNumber(database, 1, 4, 31), event);
  assert.deepEqual(database.statements[0].bindings, [1, 4, 31, 1]);
  assert.deepEqual(database.statements[3].bindings, [1, 4, 31]);
});

test("persists and reads complete PR review state within a tenant", async () => {
  const event = {
    id: 15,
    maintainer_id: 1,
    repo_id: 4,
    github_pull_request_id: 777888,
    pr_number: 31,
    linked_issue_id: 456789,
    linked_issue_number: 42,
    opener_handle: "contributor",
    opener_github_id: 8765,
    status: "reviewed",
    ci_status: "passing",
    scope_check_result: "in_scope",
    review_summary: "Clean",
    assignment_status: "assigned",
    last_reviewed_head_sha: "abc123",
    last_delivery_id: "delivery-1",
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
  const database = createDatabase({ firstResults: [event, event] });

  assert.deepEqual(
    await upsertPullRequestEvent(database, 1, 4, {
      pullRequestId: 777888,
      prNumber: 31,
      linkedIssueId: 456789,
      linkedIssueNumber: 42,
      openerHandle: "contributor",
      openerGitHubId: 8765,
      status: "reviewed",
      ciStatus: "passing",
      scopeCheckResult: "in_scope",
      reviewSummary: "Clean",
      assignmentStatus: "assigned",
      lastReviewedHeadSha: "abc123",
      lastDeliveryId: "delivery-1"
    }),
    event
  );
  assert.deepEqual(await findPullRequestEvent(database, 1, 4, 777888), event);
  assert.deepEqual(database.statements[2].bindings, [1, 4, 777888]);
});

test("finds reviewed PR state by tenant, repository, and head SHA", async () => {
  const event = {
    id: 15,
    maintainer_id: 1,
    repo_id: 4,
    github_pull_request_id: 777888,
    pr_number: 31,
    linked_issue_id: 456789,
    linked_issue_number: 42,
    opener_handle: "contributor",
    opener_github_id: 8765,
    status: "awaiting_ci",
    ci_status: "pending",
    scope_check_result: "in_scope",
    review_summary: "Clean",
    assignment_status: "assigned_match",
    last_reviewed_head_sha: "abc123",
    last_delivery_id: "delivery-1",
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
  const database = createDatabase({ firstResults: [event] });

  assert.deepEqual(await findPullRequestEventByHeadSha(database, 1, 4, "abc123"), event);
  assert.deepEqual(database.statements[0].bindings, [1, 4, "abc123"]);
});

test("updates CI state and atomically claims one merge decision", async () => {
  const database = createDatabase({
    runResults: [
      result({ changes: 1 }),
      result({ changes: 1 }),
      result({ changes: 0 }),
      result({ changes: 1 })
    ]
  });

  assert.equal(
    await updatePullRequestCiStatus(database, 1, 4, 777888, "abc123", "pending", "delivery-2"),
    true
  );
  assert.equal(
    await claimPullRequestDecision(database, 1, 4, 777888, "abc123", "delivery-3"),
    true
  );
  assert.equal(
    await claimPullRequestDecision(database, 1, 4, 777888, "abc123", "delivery-4"),
    false
  );
  assert.equal(await completePullRequestDecision(database, 1, 4, 777888, "merged"), true);
  assert.deepEqual(database.statements[0].bindings, [
    "pending",
    "delivery-2",
    1,
    4,
    777888,
    "abc123"
  ]);
  assert.deepEqual(database.statements[1].bindings, ["delivery-3", 1, 4, 777888, "abc123"]);
  assert.deepEqual(database.statements[3].bindings, ["merged", 1, 4, 777888]);
});

test("adds and lists durable repository memory", async () => {
  const memories = [
    {
      id: 21,
      maintainer_id: 1,
      repo_id: 4,
      memory_kind: "convention",
      content: "Tests accompany behavior changes.",
      source: "telegram",
      source_ref: "update:9001",
      embedding_ref: null,
      created_at: "2026-08-16 12:00:00",
      updated_at: "2026-08-16 12:00:00"
    }
  ];
  const database = createDatabase({
    runResults: [result({ changes: 1, lastRowId: 21 })],
    allResults: [result({ results: memories })]
  });

  assert.equal(
    await addAgentMemory(database, 1, 4, {
      memoryKind: "convention",
      content: "Tests accompany behavior changes.",
      source: "telegram",
      sourceRef: "update:9001"
    }),
    21
  );
  assert.deepEqual(await listAgentMemory(database, 1, 4, "convention", 25), memories);
  assert.deepEqual(database.statements[1].bindings, [1, 4, "convention", 25]);
});

test("updates self-changing memory by its stable source identity", async () => {
  const database = createDatabase();

  await upsertAgentMemory(database, 1, 4, {
    memoryKind: "scope_note",
    content: "Issue #42 scope changed.",
    source: "telegram",
    sourceRef: "scope:example/repo#42"
  });

  assert.deepEqual(database.statements[0].bindings, [
    1,
    4,
    "scope_note",
    "Issue #42 scope changed.",
    "telegram",
    "scope:example/repo#42",
    null
  ]);
  assert.match(database.statements[0].sql, /ON CONFLICT/);
  assert.match(database.statements[0].sql, /updated_at = CURRENT_TIMESTAMP/);
});

test("rejects unbounded memory reads", async () => {
  const database = createDatabase();

  await assert.rejects(listAgentMemory(database, 1, 4, undefined, 1001), /between 1 and 1000/);
});

test("lists maintainer memory in one tenant-scoped query", async () => {
  const memories = [{
    id: 21,
    maintainer_id: 1,
    repo_id: 4,
    memory_kind: "convention",
    content: "Tests accompany behavior changes.",
    source: "telegram",
    source_ref: "update:9001",
    embedding_ref: null,
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  }];
  const database = createDatabase({ allResults: [result({ results: memories })] });

  assert.deepEqual(await listMaintainerAgentMemory(database, 1, 100), memories);
  assert.deepEqual(database.statements[0].bindings, [1, 100]);
  assert.match(database.statements[0].sql, /WHERE maintainer_id = \?/);
});

test("only one concurrent CI webhook can claim a merge attempt", async () => {
  const database = createDatabase({ runResults: [result({ changes: 1 }), result({ changes: 0 })] });

  const first = await claimMergeIntentAttempt(database, 11, "2026-08-26T11:00:00.000Z");
  const second = await claimMergeIntentAttempt(database, 11, "2026-08-26T11:00:00.000Z");

  assert.equal(first, true);
  // The losing writer sees a changed updated_at and must not attempt the merge too.
  assert.equal(second, false);
  assert.match(database.statements[0].sql, /state = 'pending'/);
  assert.match(database.statements[0].sql, /updated_at = \?/);
  assert.match(database.statements[0].sql, /attempts = attempts \+ 1/);
});

test("suppresses an identical repeat notification but allows a changed one", async () => {
  const database = createDatabase({
    // A successful claim also prunes old rows, which consumes a run result.
    runResults: [result({ changes: 1 }), result({ changes: 1 }), result({ changes: 0 })]
  });

  const firstSend = await claimTelegramNotification(database, 7, 19, 73, "missing_linked_issue", "aaaa1111");
  const duplicate = await claimTelegramNotification(database, 7, 19, 73, "missing_linked_issue", "aaaa1111");

  assert.equal(firstSend, true);
  assert.equal(duplicate, false);
  const insert = database.statements[0];
  assert.match(insert.sql, /INSERT INTO telegram_notifications/);
  assert.match(insert.sql, /fingerprint <> excluded\.fingerprint/);
  assert.deepEqual(insert.bindings.slice(0, 5), [7, 19, 73, "missing_linked_issue", "aaaa1111"]);
});

function createDatabase({ firstResults = [], runResults = [], allResults = [] } = {}) {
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
          return runResults.shift() ?? result({ changes: 1 });
        },
        async all() {
          return allResults.shift() ?? result({ results: [] });
        }
      };

      database.statements.push(statement);
      return statement;
    },
    async batch(statements) {
      database.batches.push(statements);
      return statements.map(() => result({ changes: 1 }));
    }
  };

  return database;
}

function result({ changes = 0, lastRowId = 0, results = [] } = {}) {
  return {
    success: true,
    results,
    meta: {
      changes,
      duration: 0,
      last_row_id: lastRowId,
      changed_db: changes > 0,
      rows_read: results.length,
      rows_written: changes,
      size_after: 0
    }
  };
}
