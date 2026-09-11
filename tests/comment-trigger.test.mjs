import assert from "node:assert/strict";
import test from "node:test";

import { isAuthorizedReviewTrigger, parseReviewTriggerComment } from "../src/github/comment-trigger.ts";

test("recognizes a review request addressed to the app", () => {
  assert.equal(parseReviewTriggerComment("@mergekeeper review", "mergekeeper"), true);
  assert.equal(parseReviewTriggerComment("@MergeKeeper Review", "mergekeeper"), true);
  assert.equal(parseReviewTriggerComment("@mergekeeper[bot] review", "mergekeeper"), true);
  assert.equal(parseReviewTriggerComment("Pushed a fix - @mergekeeper review please", "mergekeeper"), true);
});

test("ignores comments that only mention the app in passing", () => {
  assert.equal(parseReviewTriggerComment("mergekeeper review", "mergekeeper"), false);
  assert.equal(parseReviewTriggerComment("@mergekeeper thanks!", "mergekeeper"), false);
  assert.equal(parseReviewTriggerComment("@mergekeeperbot review", "mergekeeper"), false);
  assert.equal(parseReviewTriggerComment("@mergekeeper reviewer notes", "mergekeeper"), false);
  assert.equal(parseReviewTriggerComment("", "mergekeeper"), false);
});

test("lets the pull request author re-trigger their own review without an API call", async () => {
  let called = false;
  const authorized = await isAuthorizedReviewTrigger({
    owner: "example-org",
    repository: "example-repo",
    commentAuthorLogin: "OctoCat",
    pullRequestAuthorLogin: "octocat",
    token: "ghs_token",
    fetcher: async () => {
      called = true;
      return Response.json({ permission: "none" });
    }
  });

  assert.equal(authorized, true);
  assert.equal(called, false);
});

test("allows a collaborator with write access and refuses everyone else", async () => {
  const permissionFetcher = (permission) => async (input) => {
    assert.match(new Request(input).url, /\/collaborators\/[^/]+\/permission$/);
    return Response.json({ permission });
  };

  for (const permission of ["admin", "maintain", "write"]) {
    assert.equal(
      await isAuthorizedReviewTrigger({
        owner: "example-org",
        repository: "example-repo",
        commentAuthorLogin: "helpful-dev",
        pullRequestAuthorLogin: "octocat",
        token: "ghs_token",
        fetcher: permissionFetcher(permission)
      }),
      true,
      permission + " should be allowed"
    );
  }

  for (const permission of ["triage", "read", "none"]) {
    assert.equal(
      await isAuthorizedReviewTrigger({
        owner: "example-org",
        repository: "example-repo",
        commentAuthorLogin: "passer-by",
        pullRequestAuthorLogin: "octocat",
        token: "ghs_token",
        fetcher: permissionFetcher(permission)
      }),
      false,
      permission + " should be refused"
    );
  }
});

test("treats an unconfirmable association as no access rather than an error", async () => {
  const authorized = await isAuthorizedReviewTrigger({
    owner: "example-org",
    repository: "example-repo",
    commentAuthorLogin: "outside-contributor",
    pullRequestAuthorLogin: "octocat",
    token: "ghs_token",
    fetcher: async () => Response.json({ message: "Not Found" }, { status: 404 })
  });

  assert.equal(authorized, false);
});
