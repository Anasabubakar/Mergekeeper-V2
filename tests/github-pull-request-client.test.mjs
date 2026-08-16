import assert from "node:assert/strict";
import test from "node:test";

import { GitHubApiError } from "../src/github/app-auth.ts";
import { getGitHubPullRequestDiff } from "../src/github/pull-request-client.ts";

const token = "ghs_example-installation-token";

test("authenticates and reads a bounded pull request diff", async () => {
  let capturedRequest;
  const result = await getGitHubPullRequestDiff({
    owner: "example-org",
    repository: "example-repo",
    pullRequestNumber: 73,
    token,
    fetcher: async (input, init) => {
      capturedRequest = new Request(input, init);
      return new Response("diff --git a/src/state.ts b/src/state.ts\n+saveReview();");
    }
  });

  assert.deepEqual(result, {
    text: "diff --git a/src/state.ts b/src/state.ts\n+saveReview();",
    truncated: false
  });
  assert.equal(
    capturedRequest.url,
    "https://api.github.com/repos/example-org/example-repo/pulls/73"
  );
  assert.equal(capturedRequest.headers.get("authorization"), "Bearer " + token);
  assert.equal(capturedRequest.headers.get("accept"), "application/vnd.github.diff");
  assert.equal(capturedRequest.headers.get("x-github-api-version"), "2026-03-10");
});

test("marks a declared oversized diff as truncated without buffering it", async () => {
  const result = await getGitHubPullRequestDiff({
    owner: "example-org",
    repository: "example-repo",
    pullRequestNumber: 73,
    token,
    fetcher: async () =>
      new Response("not read", {
        headers: { "content-length": String(128 * 1024 + 1) }
      })
  });

  assert.deepEqual(result, { text: "", truncated: true });
});

test("marks a streamed oversized diff as truncated at the byte limit", async () => {
  const result = await getGitHubPullRequestDiff({
    owner: "example-org",
    repository: "example-repo",
    pullRequestNumber: 73,
    token,
    fetcher: async () => new Response("x".repeat(128 * 1024 + 10))
  });

  assert.equal(result.truncated, true);
  assert.equal(result.text.length, 128 * 1024);
});

test("surfaces GitHub diff failures without exposing the installation token", async () => {
  await assert.rejects(
    getGitHubPullRequestDiff({
      owner: "example-org",
      repository: "example-repo",
      pullRequestNumber: 73,
      token,
      fetcher: async () =>
        Response.json(
          { message: "Diff is unavailable" },
          { status: 406, headers: { "x-github-request-id": "diff-request-123" } }
        )
    }),
    (error) => {
      assert.equal(error instanceof GitHubApiError, true);
      assert.equal(error.status, 406);
      assert.equal(error.requestId, "diff-request-123");
      assert.equal(error.message.includes(token), false);
      assert.match(error.message, /Diff is unavailable/);
      return true;
    }
  );
});
