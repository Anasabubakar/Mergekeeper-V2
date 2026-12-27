import assert from "node:assert/strict";
import test from "node:test";

import { isMissedPullRequest } from "../src/review/github-poll.ts";

test("treats a pull request with no recorded event as missed", () => {
  // The opened delivery never arrived, so nothing in D1 knows this PR exists.
  assert.equal(isMissedPullRequest(null, "abc123"), true);
});

test("treats a reviewed pull request with a newer head as missed", () => {
  for (const status of ["reviewed", "awaiting_ci", "needs_changes", "out_of_scope"]) {
    assert.equal(
      isMissedPullRequest({ status, last_reviewed_head_sha: "old-sha" }, "new-sha"),
      true,
      status + " with a new head should be re-reviewed"
    );
  }
});

test("leaves an already-reviewed head alone", () => {
  for (const status of ["reviewed", "awaiting_ci", "needs_changes", "out_of_scope"]) {
    assert.equal(
      isMissedPullRequest({ status, last_reviewed_head_sha: "same-sha" }, "same-sha"),
      false,
      status + " at the reviewed head is not missed work"
    );
  }
});

test("leaves pull requests waiting on a human decision alone", () => {
  // Re-triggering these would repeat an escalation the maintainer has already seen.
  for (const status of [
    "missing_linked_issue",
    "multiple_linked_issues",
    "linked_issue_unresolved",
    "awaiting_review",
    "awaiting_ai_provider",
    "held",
    "review_failed"
  ]) {
    assert.equal(
      isMissedPullRequest({ status, last_reviewed_head_sha: "old-sha" }, "new-sha"),
      false,
      status + " is waiting on a human, not on a missed webhook"
    );
  }
});
