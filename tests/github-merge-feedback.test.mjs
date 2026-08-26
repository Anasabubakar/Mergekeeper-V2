import assert from "node:assert/strict";
import test from "node:test";

import { describeUnbypassableMergeFailure, postPullRequestBlockComment } from "../src/github/merge-feedback.ts";

const token = "ghs_example-installation-token";

test("flags a GitHub permission/ruleset 403 as not fixable by maintainer override", () => {
  const note = describeUnbypassableMergeFailure(
    "GitHub pull request merge request failed with 403: Resource not accessible by integration"
  );
  assert.match(note, /Bypass actor/);
  assert.match(note, /merge override can't force it through/);
});

test("flags a required-status-check ruleset violation as not fixable by maintainer override", () => {
  const note = describeUnbypassableMergeFailure(
    "GitHub pull request merge request failed with 405: Repository rule violations found\n\nRequired status check \"build-and-test\" is failing."
  );
  assert.match(note, /Bypass actor/);
  assert.match(note, /independent of MergeKeeper's review/);
});

test("does not flag an ordinary merge failure as unbypassable", () => {
  assert.equal(describeUnbypassableMergeFailure("Head branch was modified"), null);
});

test("posts bypass-actor guidance on the PR when GitHub rejects the merge for permissions", async () => {
  let commentBody;
  await postPullRequestBlockComment({
    owner: "TrusTrove",
    repository: "TrusTrove-contract",
    pullRequestNumber: 666,
    token,
    state: { state: "open", draft: false, headSha: "abc123", mergeable: true, baseRef: "main" },
    blocker: {
      kind: "merge_failed",
      reason: "GitHub pull request merge request failed with 403: Resource not accessible by integration"
    },
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("/comments?per_page=100")) return Response.json([]);
      commentBody = (await request.json()).body;
      return Response.json({ id: 1, html_url: "https://github.com/TrusTrove/TrusTrove-contract/pull/666#issuecomment-1" });
    }
  });

  assert.match(commentBody, /Bypass actor/);
  assert.match(commentBody, /Contents: Read & write/);
});
