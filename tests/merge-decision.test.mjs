import assert from "node:assert/strict";
import test from "node:test";

import { evaluateMergeDecision } from "../src/review/merge-decision.ts";

const repository = {
  id: 19,
  maintainer_id: 7,
  github_repository_id: 987654,
  github_installation_id: 222333444,
  owner: "example-org",
  name: "example-repo",
  full_name: "example-org/example-repo",
  merge_permission: 1,
  merge_method: "squash",
  review_strictness: "strict",
  custom_guidance: "Require tests.",
  connected_mcp_json: "[]",
  active: 1,
  created_at: "2026-08-16 12:00:00",
  updated_at: "2026-08-16 12:00:00"
};

const pullRequest = {
  id: 23,
  maintainer_id: 7,
  repo_id: 19,
  github_pull_request_id: 777888,
  pr_number: 73,
  linked_issue_id: 998877,
  linked_issue_number: 42,
  opener_handle: "octocat",
  opener_github_id: 12345,
  status: "awaiting_ci",
  ci_status: "pending",
  scope_check_result: "in_scope",
  review_summary: "The change matches the issue and repository guidance.",
  assignment_status: "assigned_match",
  last_reviewed_head_sha: "abc123",
  last_delivery_id: "delivery-1",
  created_at: "2026-08-16 12:00:00",
  updated_at: "2026-08-16 12:00:00"
};

test("blocks auto-merge when no CI is reported", async () => {
  const database = createDatabase([result({ changes: 1 })]);
  let writeCalls = 0;

  const outcome = await evaluateMergeDecision({
    database,
    maintainerId: 7,
    repository,
    pullRequest,
    deliveryId: "delivery-2",
    installationToken: "ghs_example-token",
    telegramUserId: 812345678,
    telegramToken: "1234567890:telegram-test-token",
    githubFetcher: async (input) => {
      const url = String(input);

      if (url.includes("/check-runs")) {
        return Response.json({ total_count: 0, check_runs: [] });
      }

      if (url.includes("/status?")) {
        return Response.json({ state: "pending", total_count: 0, statuses: [] });
      }

      writeCalls += 1;
      return Response.json({});
    }
  });

  assert.equal(outcome, "ci_missing");
  assert.equal(writeCalls, 0);
  assert.deepEqual(database.statements[1].bindings.slice(0, 2), ["missing", "delivery-2"]);
});

test("comments actionable rebase steps when a clean PR has merge conflicts", async () => {
  const database = createDatabase([result({ changes: 1 })]);
  const requests = [];

  const outcome = await evaluateMergeDecision({
    database,
    maintainerId: 7,
    repository,
    pullRequest,
    deliveryId: "delivery-conflict",
    installationToken: "ghs_example-token",
    telegramUserId: 812345678,
    telegramToken: "1234567890:telegram-test-token",
    githubFetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.includes("/check-runs")) {
        return Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] });
      }
      if (request.url.includes("/status?")) {
        return Response.json({ state: "pending", total_count: 0, statuses: [] });
      }
      if (request.url.endsWith("/pulls/73")) {
        return Response.json({ state: "open", draft: false, head: { sha: "abc123" }, base: { ref: "develop" }, mergeable: false });
      }
      if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
      if (request.url.endsWith("/issues/73/comments")) {
        return Response.json({ id: 993, html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-993" });
      }
      throw new Error("Unexpected GitHub request: " + request.url);
    }
  });

  assert.equal(outcome, "merge_conflict");
  assert.equal(requests.some((request) => request.url.endsWith("/reviews")), false);
  assert.equal(requests.some((request) => request.url.endsWith("/merge")), false);
  const commentRequest = requests.find((request) => request.url.endsWith("/issues/73/comments"));
  const body = (await commentRequest.json()).body;
  assert.match(body, /merge conflicts with the current base branch/);
  assert.match(body, /rebase or merge `develop`/);
  assert.match(body, /automatically re-review/);
});

test("comments the failing CI check and its details URL", async () => {
  const database = createDatabase([result({ changes: 1 })]);
  const requests = [];

  const outcome = await evaluateMergeDecision({
    database,
    maintainerId: 7,
    repository,
    pullRequest,
    deliveryId: "delivery-ci-failure",
    installationToken: "ghs_example-token",
    telegramUserId: 812345678,
    telegramToken: "1234567890:telegram-test-token",
    githubFetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.includes("/check-runs")) {
        return Response.json({
          total_count: 1,
          check_runs: [{
            name: "Lint, type-check & build",
            status: "completed",
            conclusion: "failure",
            details_url: "https://github.com/example-org/example-repo/actions/runs/123"
          }]
        });
      }
      if (request.url.includes("/status?")) {
        return Response.json({ state: "pending", total_count: 0, statuses: [] });
      }
      if (request.url.endsWith("/pulls/73")) {
        return Response.json({ state: "open", draft: false, head: { sha: "abc123" }, mergeable: true });
      }
      if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
      if (request.url.endsWith("/issues/73/comments")) {
        return Response.json({ id: 993, html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-993" });
      }
      throw new Error("Unexpected GitHub request: " + request.url);
    }
  });

  assert.equal(outcome, "ci_failing");
  assert.equal(requests.some((request) => request.url.endsWith("/reviews")), false);
  assert.equal(requests.some((request) => request.url.endsWith("/merge")), false);
  const commentRequest = requests.find((request) => request.url.endsWith("/issues/73/comments"));
  const body = (await commentRequest.json()).body;
  assert.match(body, /`Lint, type-check & build`/);
  assert.match(body, /actions\/runs\/123/);
  assert.match(body, /Commit and push the fix/);
});

test("approves but does not merge when repository merge permission is disabled", async () => {
  const database = createDatabase([
    result({ changes: 1 }),
    result({ changes: 1 }),
    result({ changes: 1 })
  ]);
  const requests = [];

  const outcome = await evaluateMergeDecision({
    database,
    maintainerId: 7,
    repository: { ...repository, merge_permission: 0 },
    pullRequest,
    deliveryId: "delivery-2",
    installationToken: "ghs_example-token",
    telegramUserId: 812345678,
    telegramToken: "1234567890:telegram-test-token",
    githubFetcher: passingGitHubFetcher(requests)
  });

  assert.equal(outcome, "approved");
  assert.equal(requests.some((request) => request.url.endsWith("/merge")), false);
  const reviewRequest = requests.find((request) => request.url.endsWith("/reviews"));
  assert.equal((await reviewRequest.json()).event, "APPROVE");
  assert.deepEqual(database.statements[3].bindings, ["approved", 7, 19, 777888]);
});

test("sends the digest, merges, and posts point eligibility for the recorded assignee", async () => {
  const database = createDatabase([
    result({ changes: 1 }),
    result({ changes: 1 }),
    result({ changes: 1 })
  ]);
  const requests = [];
  const telegramRequests = [];

  const outcome = await evaluateMergeDecision({
    database,
    maintainerId: 7,
    repository,
    pullRequest,
    deliveryId: "delivery-2",
    installationToken: "ghs_example-token",
    telegramUserId: 812345678,
    telegramToken: "1234567890:telegram-test-token",
    githubFetcher: passingGitHubFetcher(requests),
    telegramFetcher: async (input, init) => {
      telegramRequests.push(new Request(input, init));
      return Response.json({ ok: true, result: { message_id: 91 } });
    }
  });

  assert.equal(outcome, "merged");
  assert.equal(telegramRequests.length, 1);
  assert.deepEqual(await telegramRequests[0].json(), {
    chat_id: 812345678,
    text: [
      " Status — example-org/example-repo #73",
      "Issue: #42",
      "Scope: ✅ in scope",
      "CI: ✅ passing",
      "Review: The change matches the issue and repository guidance."
    ].join("\n")
  });
  const mergeRequest = requests.find((request) => request.url.endsWith("/merge"));
  assert.deepEqual(await mergeRequest.json(), { sha: "abc123", merge_method: "squash" });
  const commentRequest = requests.find((request) => request.url.endsWith("/issues/73/comments"));
  assert.match((await commentRequest.json()).body, /Point eligible: @octocat/);
  // Found by shape: the notification fan-out reads pr_review_origins mid-sequence, so a
  // positional index here would shift whenever the notification path changes.
  const statusUpdate = database.statements.find((statement) => statement.bindings[0] === "merged");
  assert.deepEqual(statusUpdate.bindings, ["merged", 7, 19, 777888]);
});

test("automatically updates an out-of-date branch instead of waiting", async () => {
  const database = createDatabase([result({ changes: 1 })]);
  const requests = [];

  const outcome = await evaluateMergeDecision({
    database,
    maintainerId: 7,
    repository,
    pullRequest,
    deliveryId: "delivery-behind",
    installationToken: "ghs_example-token",
    telegramUserId: 812345678,
    telegramToken: "1234567890:telegram-test-token",
    githubFetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.includes("/check-runs")) {
        return Response.json({
          total_count: 1,
          check_runs: [{ status: "completed", conclusion: "success" }]
        });
      }
      if (request.url.includes("/status?")) {
        return Response.json({ state: "pending", total_count: 0, statuses: [] });
      }
      if (request.url.endsWith("/pulls/73")) {
        return Response.json({
          state: "open",
          draft: false,
          head: { sha: "abc123" },
          mergeable: true,
          mergeable_state: "behind"
        });
      }
      if (request.url.endsWith("/pulls/73/update-branch")) {
        return Response.json({ message: "Updating pull request branch.", url: "https://example" });
      }
      // A repository requiring up-to-date branches rejects the stale merge like this.
      if (request.url.endsWith("/pulls/73/merge")) {
        return Response.json(
          { message: "Repository rule violations found\n\nRequired status check \"build-and-test\" is expected." },
          { status: 405 }
        );
      }
      if (request.url.endsWith("/reviews")) {
        return Response.json({ id: 992, state: "APPROVED", html_url: "https://github.com/example-org/example-repo/pull/73#pullrequestreview-992" });
      }
      if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
      if (request.url.endsWith("/issues/73/comments")) {
        return Response.json({ id: 993, html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-993" });
      }
      throw new Error("Unexpected GitHub request: " + request.url);
    },
    telegramFetcher: async () => Response.json({ ok: true, result: { message_id: 91 } })
  });

  assert.equal(outcome, "branch_updating");
  // The merge is attempted first; the refresh is the response to GitHub's rejection.
  assert.equal(requests.some((request) => request.url.endsWith("/merge")), true);
  const updateRequest = requests.find((request) => request.url.endsWith("/update-branch"));
  assert.equal(updateRequest.method, "PUT");
  assert.deepEqual(await updateRequest.json(), { expected_head_sha: "abc123" });
  const commentRequest = requests.find((request) => request.url.endsWith("/issues/73/comments"));
  assert.match((await commentRequest.json()).body, /out-of-date with the base branch/);
});

test("does not claim a merge when the reviewed head changed", async () => {
  const database = createDatabase([result({ changes: 1 })]);

  const outcome = await evaluateMergeDecision({
    database,
    maintainerId: 7,
    repository,
    pullRequest,
    deliveryId: "delivery-2",
    installationToken: "ghs_example-token",
    telegramUserId: 812345678,
    telegramToken: "1234567890:telegram-test-token",
    githubFetcher: async (input) => {
      const url = String(input);

      if (url.includes("/check-runs")) {
        return Response.json({
          total_count: 1,
          check_runs: [{ status: "completed", conclusion: "success" }]
        });
      }

      if (url.includes("/status?")) {
        return Response.json({ state: "pending", total_count: 0, statuses: [] });
      }

      return Response.json({ state: "open", draft: false, head: { sha: "new456" }, mergeable: true });
    }
  });

  assert.equal(outcome, "head_changed");
  assert.equal(database.statements.length, 2);
});

test("blocks approval and merge while the maintainer hold is active", async () => {
  const database = createDatabase([], [{ hold: 1 }]);
  let githubCalls = 0;

  const outcome = await evaluateMergeDecision({
    database,
    maintainerId: 7,
    repository,
    pullRequest,
    deliveryId: "delivery-2",
    installationToken: "ghs_example-token",
    telegramUserId: 812345678,
    telegramToken: "1234567890:telegram-test-token",
    githubFetcher: async () => {
      githubCalls += 1;
      return Response.json({});
    }
  });

  assert.equal(outcome, "held");
  assert.equal(githubCalls, 0);
  assert.equal(database.statements.length, 1);
});

function passingGitHubFetcher(requests) {
  return async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);

    if (request.url.includes("/check-runs")) {
      return Response.json({
        total_count: 1,
        check_runs: [{ status: "completed", conclusion: "success" }]
      });
    }

    if (request.url.includes("/status?")) {
      return Response.json({ state: "pending", total_count: 0, statuses: [] });
    }

    if (request.url.endsWith("/pulls/73")) {
      return Response.json({
        state: "open",
        draft: false,
        head: { sha: "abc123" },
        mergeable: true
      });
    }

    if (request.url.endsWith("/reviews")) {
      return Response.json({
        id: 992,
        state: "APPROVED",
        html_url: "https://github.com/example-org/example-repo/pull/73#pullrequestreview-992"
      });
    }

    if (request.url.endsWith("/merge")) {
      return Response.json({
        merged: true,
        message: "Pull Request successfully merged",
        sha: "merge456"
      });
    }

    if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
    if (request.url.endsWith("/issues/73/comments")) {
      return Response.json({
        id: 993,
        html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-993"
      });
    }

    throw new Error("Unexpected GitHub request: " + request.url);
  };
}

function createDatabase(runResults, firstResults = []) {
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
        async run() {
          return runResults.shift() ?? result({ changes: 1 });
        },
        async first() {
          return firstResults.shift() ?? null;
        }
      };

      database.statements.push(statement);
      return statement;
    }
  };

  return database;
}

function result({ changes = 0 } = {}) {
  return {
    success: true,
    results: [],
    meta: {
      changes,
      duration: 0,
      last_row_id: 0,
      changed_db: changes > 0,
      rows_read: 0,
      rows_written: changes,
      size_after: 0
    }
  };
}

test("owner policy wins over enabled merge settings even with green CI", async () => {
  const database = createDatabase(Array.from({ length: 3 }, () => result({ changes: 1 })));
  const requests = [];
  const outcome = await evaluateMergeDecision({
    database, maintainerId: 7,
    repository: { ...repository, owner: "Anasabubakar", full_name: "Anasabubakar/example-repo" },
    pullRequest, deliveryId: "review-only", installationToken: "example",
    telegramUserId: 812345678, telegramToken: "example", githubFetcher: passingGitHubFetcher(requests)
  });
  assert.equal(outcome, "reviewed");
  assert.ok(requests.every((request) => request.method === "GET"));
  assert.deepEqual(database.statements[3].bindings, ["reviewed", 7, 19, 777888]);
});
