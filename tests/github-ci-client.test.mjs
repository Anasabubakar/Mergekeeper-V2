import assert from "node:assert/strict";
import test from "node:test";

import { GitHubApiError } from "../src/github/app-auth.ts";
import { getGitHubCiStatus } from "../src/github/ci-client.ts";

const token = "ghs_example-installation-token";

test("requires reported checks and returns passing when every check succeeds", async () => {
  const requests = [];
  const result = await getGitHubCiStatus({
    owner: "example-org",
    repository: "example-repo",
    ref: "abc123",
    token,
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);

      if (request.url.includes("/check-runs")) {
        return Response.json({
          total_count: 2,
          check_runs: [
            { status: "completed", conclusion: "success" },
            { status: "completed", conclusion: "neutral" }
          ]
        });
      }

      return Response.json({ state: "success", total_count: 1, statuses: [{}] });
    }
  });

  assert.deepEqual(result, { state: "passing", checkCount: 3 });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].headers.get("authorization"), "Bearer " + token);
  assert.equal(requests[0].headers.get("x-github-api-version"), "2026-03-10");
});

test("blocks auto-merge when GitHub reports no CI", async () => {
  const result = await getGitHubCiStatus({
    owner: "example-org",
    repository: "example-repo",
    ref: "abc123",
    token,
    fetcher: async (input) =>
      String(input).includes("/check-runs")
        ? Response.json({ total_count: 0, check_runs: [] })
        : Response.json({ state: "pending", total_count: 0, statuses: [] })
  });

  assert.deepEqual(result, { state: "missing", checkCount: 0 });
});

test("accepts successful check runs when no legacy statuses exist", async () => {
  const result = await getGitHubCiStatus({
    owner: "example-org",
    repository: "example-repo",
    ref: "abc123",
    token,
    fetcher: async (input) =>
      String(input).includes("/check-runs")
        ? Response.json({
            total_count: 1,
            check_runs: [{ status: "completed", conclusion: "success" }]
          })
        : Response.json({ state: "pending", total_count: 0, statuses: [] })
  });

  assert.deepEqual(result, { state: "passing", checkCount: 1 });
});

test("ignores only a Vercel authorization failure", async () => {
  const result = await getGitHubCiStatus({
    owner: "example-org",
    repository: "example-repo",
    ref: "abc123",
    token,
    fetcher: async (input) =>
      String(input).includes("/check-runs")
        ? Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] })
        : Response.json({
            state: "failure",
            total_count: 1,
            statuses: [{
              context: "Vercel",
              state: "failure",
              description: "Authorization required to deploy.",
              target_url: "https://vercel.com/git/authorize"
            }]
          })
  });

  assert.deepEqual(result, {
    state: "passing",
    checkCount: 2,
    ignoredFailures: ["Vercel authorization"]
  });
});

test("keeps real failing statuses as blockers", async () => {
  const result = await getGitHubCiStatus({
    owner: "example-org",
    repository: "example-repo",
    ref: "abc123",
    token,
    fetcher: async (input) =>
      String(input).includes("/check-runs")
        ? Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] })
        : Response.json({
            state: "failure",
            total_count: 1,
            statuses: [{ context: "CI", state: "failure", description: "Tests failed", target_url: "https://github.com" }]
          })
  });

  assert.deepEqual(result, {
    state: "failing",
    checkCount: 2,
    failures: [{ name: "CI", detailsUrl: "https://github.com" }]
  });
});

test("prioritizes failing checks over pending checks", async () => {
  const result = await getGitHubCiStatus({
    owner: "example-org",
    repository: "example-repo",
    ref: "abc123",
    token,
    fetcher: async (input) =>
      String(input).includes("/check-runs")
        ? Response.json({
            total_count: 2,
            check_runs: [
              { status: "in_progress", conclusion: null },
              { status: "completed", conclusion: "failure" }
            ]
          })
        : Response.json({ state: "pending", total_count: 0, statuses: [] })
  });

  assert.deepEqual(result, {
    state: "failing",
    checkCount: 2,
    failures: [{ name: "GitHub check" }]
  });
});

test("fails closed when a CI response is incomplete", async () => {
  const result = await getGitHubCiStatus({
    owner: "example-org",
    repository: "example-repo",
    ref: "abc123",
    token,
    fetcher: async (input) =>
      String(input).includes("/check-runs")
        ? Response.json({
            total_count: 101,
            check_runs: Array.from({ length: 100 }, () => ({
              status: "completed",
              conclusion: "success"
            }))
          })
        : Response.json({ state: "success", total_count: 0, statuses: [] })
  });

  assert.deepEqual(result, { state: "pending", checkCount: 101 });
});

test("surfaces CI API failures without exposing the installation token", async () => {
  await assert.rejects(
    getGitHubCiStatus({
      owner: "example-org",
      repository: "example-repo",
      ref: "abc123",
      token,
      fetcher: async () =>
        Response.json(
          { message: "Resource not accessible by integration" },
          { status: 403, headers: { "x-github-request-id": "ci-request-123" } }
        )
    }),
    (error) => {
      assert.equal(error instanceof GitHubApiError, true);
      assert.equal(error.status, 403);
      assert.equal(error.message.includes(token), false);
      return true;
    }
  );
});
