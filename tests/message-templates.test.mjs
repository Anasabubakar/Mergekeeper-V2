import assert from "node:assert/strict";
import test from "node:test";

import {
  formatTelegramNewPr,
  formatTelegramOutOfScope,
  formatTelegramPreMergeStatus,
  formatTelegramReviewOutcome,
  formatGitHubMergeComment
} from "../src/messages/templates.ts";

test("formats the fixed new PR notification", () => {
  assert.equal(
    formatTelegramNewPr({
      repository: "example-org/example-repo",
      pullRequestNumber: 73,
      issueNumber: 42,
      issueTitle: "Keep review state across webhook deliveries",
      contributor: "octocat"
    }),
    " New PR — example-org/example-repo\nIssue: #42 — Keep review state across webhook deliveries\nPR: #73\nOpened by: octocat"
  );
});

test("formats the fixed pre-merge digest and keeps review text on one line", () => {
  assert.equal(
    formatTelegramPreMergeStatus({
      repository: "example-org/example-repo",
      pullRequestNumber: 73,
      issueNumber: 42,
      reviewSummary: "Matches the issue.\nNo blockers found."
    }),
    " Status — example-org/example-repo #73\nIssue: #42\nScope: ✅ in scope\nCI: ✅ passing\nReview: Matches the issue. No blockers found."
  );
});

test("formats an explicit review outcome", () => {
  assert.match(formatTelegramReviewOutcome({
    repository: "example-org/example-repo",
    pullRequestNumber: 73,
    issueNumber: 42,
    scopeStatus: "in_scope",
    reviewSummary: "The change matches the issue.",
    ciStatus: "pending",
    action: "Waiting for CI before merge."
  }), /Review complete/);
});

test("formats the fixed out-of-scope escalation", () => {
  assert.equal(
    formatTelegramOutOfScope({
      repository: "example-org/example-repo",
      pullRequestNumber: 73,
      issueNumber: 42
    }),
    "⚠️ Out of scope — example-org/example-repo #73\nLinked to #42 but diff doesn't match.\nYour call — reply to merge / close / comment."
  );
});

test("formats a maintainer merge comment with assignment eligibility", () => {
  assert.equal(
    formatGitHubMergeComment({
      mergeMethod: "squash",
      assignmentStatus: "assigned_match",
      linkedIssueNumber: 42,
      openerHandle: "@contributor"
    }),
    "**Merged**\n\nMerged with `squash`.\n\nPoint eligible: @contributor was the recorded assignee for `#42`."
  );
});
