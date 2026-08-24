import assert from "node:assert/strict";
import test from "node:test";

import { GitHubApiError } from "../src/github/app-auth.ts";
import {
  createGitHubIssueComment,
  createGitHubPullRequestReview,
  upsertGitHubIssueComment
} from "../src/github/review-client.ts";

const token = "ghs_example-installation-token";

test("submits a review against the reviewed head commit", async () => {
  let capturedRequest;
  const result = await createGitHubPullRequestReview({
    owner: "example-org",
    repository: "example-repo",
    pullRequestNumber: 73,
    token,
    event: "REQUEST_CHANGES",
    body: "**Needs changes**\n\nHandle the failed write.",
    commitId: "abc123",
    fetcher: async (input, init) => {
      capturedRequest = new Request(input, init);
      return Response.json({
        id: 991,
        state: "CHANGES_REQUESTED",
        html_url: "https://github.com/example-org/example-repo/pull/73#pullrequestreview-991"
      });
    }
  });

  assert.deepEqual(result, {
    id: 991,
    state: "CHANGES_REQUESTED",
    htmlUrl: "https://github.com/example-org/example-repo/pull/73#pullrequestreview-991"
  });
  assert.equal(
    capturedRequest.url,
    "https://api.github.com/repos/example-org/example-repo/pulls/73/reviews"
  );
  assert.equal(capturedRequest.headers.get("authorization"), "Bearer " + token);
  assert.deepEqual(await capturedRequest.json(), {
    body: "**Needs changes**\n\nHandle the failed write.",
    event: "REQUEST_CHANGES",
    commit_id: "abc123"
  });
});

test("posts an out-of-scope warning on the pull request thread", async () => {
  let capturedRequest;
  const result = await createGitHubIssueComment({
    owner: "example-org",
    repository: "example-repo",
    issueNumber: 73,
    token,
    body: "**Needs review**\n\nThe diff does not match `#42`.",
    fetcher: async (input, init) => {
      capturedRequest = new Request(input, init);
      return Response.json({
        id: 992,
        html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-992"
      });
    }
  });

  assert.deepEqual(result, {
    id: 992,
    htmlUrl: "https://github.com/example-org/example-repo/pull/73#issuecomment-992"
  });
  assert.equal(
    capturedRequest.url,
    "https://api.github.com/repos/example-org/example-repo/issues/73/comments"
  );
  assert.deepEqual(await capturedRequest.json(), {
    body: "**Needs review**\n\nThe diff does not match `#42`."
  });
});

test("surfaces GitHub write failures without exposing the installation token", async () => {
  await assert.rejects(
    createGitHubIssueComment({
      owner: "example-org",
      repository: "example-repo",
      issueNumber: 73,
      token,
      body: "Warning",
      fetcher: async () =>
        Response.json(
          { message: "Resource not accessible by integration" },
          { status: 403, headers: { "x-github-request-id": "write-request-123" } }
        )
    }),
    (error) => {
      assert.equal(error instanceof GitHubApiError, true);
      assert.equal(error.status, 403);
      assert.equal(error.requestId, "write-request-123");
      assert.equal(error.message.includes(token), false);
      return true;
    }
  );
});

test("rejects malformed successful write responses", async () => {
  await assert.rejects(
    createGitHubPullRequestReview({
      owner: "example-org",
      repository: "example-repo",
      pullRequestNumber: 73,
      token,
      event: "APPROVE",
      body: "**Approved**",
      fetcher: async () => Response.json({ id: 991 })
    }),
    /response was malformed/
  );
});

test("updates an existing MergeKeeper issue comment instead of creating a duplicate", async () => {
  const requests = [];
  const result = await upsertGitHubIssueComment({
    owner: "example-org",
    repository: "example-repo",
    issueNumber: 73,
    token,
    marker: "<!-- mergekeeper:review -->",
    body: "<!-- mergekeeper:review -->\n**MergeKeeper review**\n\nUpdated summary.",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method === "GET") {
        return Response.json([{
          id: 993,
          body: "<!-- mergekeeper:review -->\n**MergeKeeper review**\n\nOld summary.",
          html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-993"
        }]);
      }
      return Response.json({
        id: 993,
        html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-993"
      });
    }
  });

  assert.equal(result.action, "updated");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[1].method, "PATCH");
  assert.equal(requests[1].url, "https://api.github.com/repos/example-org/example-repo/issues/comments/993");
  assert.equal((await requests[1].json()).body.includes("Updated summary."), true);
});

test("consolidates duplicate MergeKeeper comments after a concurrent create race", async () => {
  const requests = [];
  const result = await upsertGitHubIssueComment({
    owner: "example-org",
    repository: "example-repo",
    issueNumber: 148,
    token,
    marker: "<!-- mergekeeper:merge-status -->",
    body: "<!-- mergekeeper:merge-status -->\nUpdated blocker.",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method === "GET") {
        return Response.json([
          { id: 1001, body: "<!-- mergekeeper:merge-status -->\nOld blocker.", html_url: "https://github.com/example-org/example-repo/pull/148#issuecomment-1001" },
          { id: 1002, body: "<!-- mergekeeper:merge-status -->\nDuplicate blocker.", html_url: "https://github.com/example-org/example-repo/pull/148#issuecomment-1002" }
        ]);
      }
      if (request.method === "PATCH") {
        return Response.json({ id: 1001, html_url: "https://github.com/example-org/example-repo/pull/148#issuecomment-1001" });
      }
      return new Response(null, { status: 204 });
    }
  });

  assert.equal(result.action, "updated");
  assert.equal(requests.filter((request) => request.method === "PATCH").length, 1);
  assert.equal(requests.filter((request) => request.method === "DELETE").length, 1);
  assert.equal(requests.find((request) => request.method === "DELETE").url.endsWith("/issues/comments/1002"), true);
});
