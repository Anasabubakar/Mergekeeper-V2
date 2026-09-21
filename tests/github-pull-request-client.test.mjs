import assert from "node:assert/strict";
import test from "node:test";

import { GitHubApiError } from "../src/github/app-auth.ts";
import { getGitHubPullRequestDiff, listGitHubOpenPullRequests } from "../src/github/pull-request-client.ts";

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

test("treats a diff GitHub refuses as too large instead of throwing", async () => {
  // GitHub hard-refuses the unified diff for very large PRs (over ~20,000 lines) with a
  // 406, independent of our own byte cap. This must land in the same graceful "too large
  // to review" path as our own truncation, not surface as an opaque, unretryable failure.
  const result = await getGitHubPullRequestDiff({
    owner: "example-org",
    repository: "example-repo",
    pullRequestNumber: 73,
    token,
    fetcher: async () =>
      Response.json(
        { message: "Sorry, the diff exceeded the maximum number of lines (20000)" },
        { status: 406 }
      )
  });
  assert.deepEqual(result, { text: "", truncated: true });
});

test("surfaces other GitHub diff failures without exposing the installation token", async () => {
  await assert.rejects(
    getGitHubPullRequestDiff({
      owner: "example-org",
      repository: "example-repo",
      pullRequestNumber: 73,
      token,
      fetcher: async () =>
        Response.json(
          { message: "Internal error" },
          { status: 500, headers: { "x-github-request-id": "diff-request-123" } }
        )
    }),
    (error) => {
      assert.equal(error instanceof GitHubApiError, true);
      assert.equal(error.status, 500);
      assert.equal(error.requestId, "diff-request-123");
      assert.equal(error.message.includes(token), false);
      assert.match(error.message, /Internal error/);
      return true;
    }
  );
});

test("lists open pull requests with current head and mergeability", async () => {
  let capturedRequest;
  const result = await listGitHubOpenPullRequests({
    owner: "example-org",
    repository: "example-repo",
    token,
    fetcher: async (input, init) => {
      capturedRequest = new Request(input, init);
      return Response.json([{ number: 73, title: "Review state", state: "open", draft: false, head: { sha: "abc123" }, mergeable: true, user: { login: "dependabot[bot]" } }]);
    }
  });
  assert.deepEqual(result, [{ number: 73, title: "Review state", state: "open", draft: false, headSha: "abc123", mergeable: true, openerHandle: "dependabot[bot]" }]);
  assert.equal(capturedRequest.url, "https://api.github.com/repos/example-org/example-repo/pulls?state=open&per_page=100");
});
