import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { executePullRequestAction } from "../src/telegram/pull-request-action.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs1" },
  publicKeyEncoding: { format: "pem", type: "spki" }
});

test("a manual merge override updates an out-of-date branch instead of failing", async () => {
  const database = createDatabase([repositoryRow(), null, null]);
  const requests = [];
  const telegramMessages = [];

  const result = await executePullRequestAction({
    command: {
      kind: "merge",
      repository: "TrusTrove/TrusTrove-contract",
      pullRequestNumber: 666,
      reviewOverride: true
    },
    database,
    maintainerId: 1,
    chatId: 6276900263,
    token: "123:test",
    githubAppId: "4355710",
    githubPrivateKey: privateKey,
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);

      if (request.url.endsWith("/access_tokens")) {
        return Response.json({ token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" }, { status: 201 });
      }
      if (request.url.endsWith("/pulls/666")) {
        return Response.json({ state: "open", draft: false, head: { sha: "abc123" }, mergeable: true, mergeable_state: "behind" });
      }
      if (request.url.includes("/check-runs")) return Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] });
      if (request.url.includes("/status?")) return Response.json({ state: "pending", total_count: 0, statuses: [] });
      if (request.url.endsWith("/pulls/666/update-branch")) {
        return Response.json({ message: "Updating pull request branch.", url: "https://example" }, { status: 202 });
      }
      if (request.url.endsWith("/pulls/666/reviews")) {
        return Response.json({ id: 992, state: "APPROVED", html_url: "https://github.com/TrusTrove/TrusTrove-contract/pull/666#pullrequestreview-992" });
      }
      // A repository requiring up-to-date branches rejects the stale merge like this.
      if (request.url.endsWith("/pulls/666/merge")) {
        return Response.json(
          { message: "Repository rule violations found\n\nRequired status check \"build-and-test\" is expected." },
          { status: 405 }
        );
      }
      if (request.url.includes("/issues/666/comments?per_page=100")) return Response.json([]);
      if (request.url.endsWith("/issues/666/comments")) {
        return Response.json({ id: 991, html_url: "https://github.com/TrusTrove/TrusTrove-contract/pull/666#issuecomment-991" });
      }
      throw new Error("Unexpected GitHub request: " + request.url);
    },
    telegramFetcher: async (input, init) => {
      telegramMessages.push(new Request(input, init));
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
  });

  assert.equal(result.outcome, "pull_request_action_blocked");
  assert.equal(result.deferred, true);
  assert.match(result.message, /Merge deferred/);
  assert.match(result.message, /out-of-date with its base branch/);
  // The durable half: without this row nothing would ever come back to finish the merge.
  assert.equal(
    database.statements.some((statement) => statement.sql.includes("INSERT INTO merge_intents")),
    true
  );
  // The merge is attempted first; the refresh is the response to GitHub's rejection.
  assert.equal(requests.some((request) => request.url.endsWith("/merge")), true);
  const updateRequest = requests.find((request) => request.url.endsWith("/update-branch"));
  assert.equal(updateRequest.method, "PUT");
  assert.deepEqual(await updateRequest.json(), { expected_head_sha: "abc123" });

  const commentRequest = requests.find((request) => request.url.endsWith("/issues/666/comments"));
  const commentBody = (await commentRequest.json()).body;
  assert.match(commentBody, /mergekeeper:branch-update/);
  assert.match(commentBody, /automatic update/);
});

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
    created_at: "2026-08-26",
    updated_at: "2026-08-26"
  };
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
          return { success: true, results: [], meta: { changes: 1, duration: 0, last_row_id: 0, changed_db: true, rows_read: 0, rows_written: 1, size_after: 0 } };
        },
        async all() {
          return { success: true, results: [], meta: { changes: 0, duration: 0, last_row_id: 0, changed_db: false, rows_read: 0, rows_written: 0, size_after: 0 } };
        }
      };
      database.statements.push(statement);
      return statement;
    }
  };
  return database;
}
