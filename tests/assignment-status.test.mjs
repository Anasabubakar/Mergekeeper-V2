import assert from "node:assert/strict";
import test from "node:test";

import { determineAssignmentStatus } from "../src/review/assignment-status.ts";

test("marks a pull request unassigned when memory has no issue assignment", () => {
  assert.equal(determineAssignmentStatus(null, "octocat", 12345), "unassigned");
});

test("matches the stored GitHub identity when both IDs are available", () => {
  assert.equal(
    determineAssignmentStatus(
      { assignee_handle: "renamed-handle", assignee_github_id: 12345 },
      "octocat",
      12345
    ),
    "assigned_match"
  );
  assert.equal(
    determineAssignmentStatus(
      { assignee_handle: "octocat", assignee_github_id: 67890 },
      "octocat",
      12345
    ),
    "assigned_mismatch"
  );
});

test("falls back to normalized case-insensitive handle comparison", () => {
  assert.equal(
    determineAssignmentStatus(
      { assignee_handle: "@OctoCat", assignee_github_id: null },
      "octocat",
      12345
    ),
    "assigned_match"
  );
  assert.equal(
    determineAssignmentStatus(
      { assignee_handle: "@someone-else", assignee_github_id: null },
      "octocat",
      12345
    ),
    "assigned_mismatch"
  );
});
