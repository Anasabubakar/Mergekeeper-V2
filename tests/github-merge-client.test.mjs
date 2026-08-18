import assert from "node:assert/strict";
import test from "node:test";

import { GitHubApiError } from "../src/github/app-auth.ts";
import {
  closeGitHubPullRequest,
  getGitHubPullRequestState,
  mergeGitHubPullRequest
} from "../src/github/merge-client.ts";

const token = "ghs_example-installation-token";

test("reads the current pull request state before a merge decision", async () => {
  let capturedRequest;
  const result = await getGitHubPullRequestState({
    owner: "example-org",
    repository: "example-repo",
    pullRequestNumber: 73,
    token,
    fetcher: async (input, init) => {
      capturedRequest = new Request(input, init);
      return Response.json({
        state: "open",
        draft: false,
        head: { sha: "abc123" },
        mergeable: true
      });
    }
  });

  assert.deepEqual(result, {
    state: "open",
    draft: false,
    headSha: "abc123",
    mergeable: true
  });
  assert.equal(capturedRequest.method, "GET");
  assert.equal(capturedRequest.headers.get("authorization"), "Bearer " + token);
});

test("merges the reviewed SHA using the repository merge method", async () => {
  let capturedRequest;
  const result = await mergeGitHubPullRequest({
    owner: "example-org",
    repository: "example-repo",
    pullRequestNumber: 73,
    token,
    headSha: "abc123",
    mergeMethod: "squash",
    fetcher: async (input, init) => {
      capturedRequest = new Request(input, init);
      return Response.json({
        merged: true,
        message: "Pull Request successfully merged",
        sha: "merge456"
      });
    }
  });

  assert.deepEqual(result, {
    merged: true,
    message: "Pull Request successfully merged",
    sha: "merge456"
  });
  assert.equal(capturedRequest.method, "PUT");
  assert.deepEqual(await capturedRequest.json(), {
    sha: "abc123",
    merge_method: "squash"
  });
});

test("returns a clean non-merged result when GitHub declines the merge", async () => {
  const result = await mergeGitHubPullRequest({
    owner: "example-org",
    repository: "example-repo",
    pullRequestNumber: 73,
    token,
    headSha: "abc123",
    mergeMethod: "merge",
    fetcher: async () =>
      Response.json({
        merged: false,
        message: "Head branch was modified",
        sha: null
      })
  });

  assert.deepEqual(result, {
    merged: false,
    message: "Head branch was modified",
    sha: null
  });
});

test("surfaces merge API failures without exposing the installation token", async () => {
  await assert.rejects(
    mergeGitHubPullRequest({
      owner: "example-org",
      repository: "example-repo",
      pullRequestNumber: 73,
      token,
      headSha: "abc123",
      mergeMethod: "squash",
      fetcher: async () =>
        Response.json(
          { message: "Required status check is failing" },
          { status: 405, headers: { "x-github-request-id": "merge-request-123" } }
        )
    }),
    (error) => {
      assert.equal(error instanceof GitHubApiError, true);
      assert.equal(error.status, 405);
      assert.equal(error.message.includes(token), false);
      return true;
    }
  );
});

test("rejects unsupported merge methods before calling GitHub", async () => {
  let calls = 0;

  await assert.rejects(
    mergeGitHubPullRequest({
      owner: "example-org",
      repository: "example-repo",
      pullRequestNumber: 73,
      token,
      headSha: "abc123",
      mergeMethod: "rebase",
      fetcher: async () => {
        calls += 1;
        return Response.json({});
      }
    }),
    /squash or merge/
  );
  assert.equal(calls, 0);
});

test("closes an open pull request through the GitHub API", async () => {
  let capturedRequest;
  const result = await closeGitHubPullRequest({
    owner: "example-org",
    repository: "example-repo",
    pullRequestNumber: 73,
    token,
    fetcher: async (input, init) => {
      capturedRequest = new Request(input, init);
      return Response.json({ state: "closed", html_url: "https://github.com/example-org/example-repo/pull/73" });
    }
  });

  assert.deepEqual(result, {
    state: "closed",
    htmlUrl: "https://github.com/example-org/example-repo/pull/73"
  });
  assert.equal(capturedRequest.method, "PATCH");
  assert.deepEqual(await capturedRequest.json(), { state: "closed" });
});
