import assert from "node:assert/strict";
import test from "node:test";

import { GitHubApiError } from "../src/github/app-auth.ts";
import { getGitHubIssue } from "../src/github/issue-client.ts";

const token = "ghs_example-installation-token";

test("authenticates and reads a repository issue", async () => {
  let capturedRequest;
  const fetcher = async (input, init) => {
    capturedRequest = new Request(input, init);
    return Response.json({
      id: 998877,
      number: 42,
      title: "Keep review state across webhook deliveries",
      body: "Persist review context in D1.",
      state: "open",
      html_url: "https://github.com/example-org/example-repo/issues/42"
    });
  };

  assert.deepEqual(
    await getGitHubIssue({
      owner: "example-org",
      repository: "example-repo",
      issueNumber: 42,
      token,
      fetcher
    }),
    {
      id: 998877,
      number: 42,
      title: "Keep review state across webhook deliveries",
      body: "Persist review context in D1.",
      state: "open",
      htmlUrl: "https://github.com/example-org/example-repo/issues/42"
    }
  );
  assert.equal(
    capturedRequest.url,
    "https://api.github.com/repos/example-org/example-repo/issues/42"
  );
  assert.equal(capturedRequest.headers.get("authorization"), "Bearer " + token);
  assert.equal(capturedRequest.headers.get("accept"), "application/vnd.github+json");
  assert.equal(capturedRequest.headers.get("x-github-api-version"), "2026-03-10");
});

test("returns null when an issue-number reference resolves to a pull request", async () => {
  const fetcher = async () =>
    Response.json({
      id: 998877,
      number: 42,
      title: "Another pull request",
      body: null,
      state: "open",
      html_url: "https://github.com/example-org/example-repo/pull/42",
      pull_request: {
        url: "https://api.github.com/repos/example-org/example-repo/pulls/42"
      }
    });

  assert.equal(
    await getGitHubIssue({
      owner: "example-org",
      repository: "example-repo",
      issueNumber: 42,
      token,
      fetcher
    }),
    null
  );
});

test("surfaces GitHub issue API failures without exposing the token", async () => {
  const fetcher = async () =>
    Response.json(
      { message: "Not Found" },
      { status: 404, headers: { "x-github-request-id": "issue-request-123" } }
    );

  await assert.rejects(
    getGitHubIssue({
      owner: "example-org",
      repository: "example-repo",
      issueNumber: 42,
      token,
      fetcher
    }),
    (error) => {
      assert.equal(error instanceof GitHubApiError, true);
      assert.equal(error.status, 404);
      assert.equal(error.requestId, "issue-request-123");
      assert.equal(error.message.includes(token), false);
      return true;
    }
  );
});

test("rejects malformed successful issue responses", async () => {
  const fetcher = async () => Response.json({ id: 998877, number: 42 });

  await assert.rejects(
    getGitHubIssue({
      owner: "example-org",
      repository: "example-repo",
      issueNumber: 42,
      token,
      fetcher
    }),
    /response was malformed/
  );
});
