import assert from "node:assert/strict";
import test from "node:test";

import { parseAssignmentInstruction } from "../src/telegram/assignment-instruction.ts";

test("parses a repository-qualified assignment instruction", () => {
  assert.deepEqual(
    parseAssignmentInstruction(
      "AfriWage/AfriWage issue #42 is assigned to @someone."
    ),
    {
      repository: "AfriWage/AfriWage",
      issueNumber: 42,
      assigneeHandle: "someone"
    }
  );
});

test("parses an assignment instruction without a repository", () => {
  assert.deepEqual(parseAssignmentInstruction("issue #7 is assigned to @Some-One"), {
    repository: null,
    issueNumber: 7,
    assigneeHandle: "Some-One"
  });
});

test("matches assignment wording case-insensitively", () => {
  assert.deepEqual(parseAssignmentInstruction("ISSUE #9 IS ASSIGNED TO @maintainer"), {
    repository: null,
    issueNumber: 9,
    assigneeHandle: "maintainer"
  });
});

test("ignores unrelated or malformed messages", () => {
  assert.equal(parseAssignmentInstruction("please review issue #42"), null);
  assert.equal(parseAssignmentInstruction("issue #0 is assigned to @someone"), null);
  assert.equal(parseAssignmentInstruction("issue #42 is assigned to someone"), null);
  assert.equal(parseAssignmentInstruction("issue #42 is assigned to @bad--handle"), null);
  assert.equal(parseAssignmentInstruction(null), null);
});
