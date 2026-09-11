import assert from "node:assert/strict";
import test from "node:test";

import { approveGitHubWorkflowRun } from "../src/github/workflow-run-client.ts";

test("approves a waiting workflow run", async () => {
  const requests = [];
  await approveGitHubWorkflowRun({
    owner: "example-org",
    repository: "example-repo",
    runId: 556677,
    token: "ghs_token",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return new Response(null, { status: 201 });
    }
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.equal(
    requests[0].url,
    "https://api.github.com/repos/example-org/example-repo/actions/runs/556677/approve"
  );
  assert.equal(requests[0].headers.get("authorization"), "Bearer ghs_token");
});

test("surfaces the API status when approval is refused", async () => {
  // Most often this is the App missing the actions:write permission grant.
  await assert.rejects(
    approveGitHubWorkflowRun({
      owner: "example-org",
      repository: "example-repo",
      runId: 556677,
      token: "ghs_token",
      fetcher: async () =>
        Response.json({ message: "Resource not accessible by integration" }, { status: 403 })
    }),
    (error) => {
      assert.equal(error.status, 403);
      assert.match(error.message, /Resource not accessible by integration/);
      return true;
    }
  );
});

test("rejects an invalid run identifier before calling GitHub", async () => {
  let called = false;
  await assert.rejects(
    approveGitHubWorkflowRun({
      owner: "example-org",
      repository: "example-repo",
      runId: 0,
      token: "ghs_token",
      fetcher: async () => {
        called = true;
        return new Response(null, { status: 201 });
      }
    }),
    /positive integer/
  );
  assert.equal(called, false);
});
