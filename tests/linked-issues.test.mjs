import assert from "node:assert/strict";
import test from "node:test";

import { extractLinkedIssueNumbers } from "../src/github/linked-issues.ts";

test("extracts and deduplicates current-repository issue references in body order", () => {
  const body = [
    "Fixes #42 and resolves K1NGD4VID/Mergekeeper-V2#57.",
    "Context: https://github.com/K1NGD4VID/Mergekeeper-V2/issues/42"
  ].join("\n");

  assert.deepEqual(extractLinkedIssueNumbers(body, "K1NGD4VID/Mergekeeper-V2"), [42, 57]);
});

test("ignores qualified references and issue URLs for other repositories", () => {
  const body = [
    "Related: another/project#9",
    "https://github.com/another/project/issues/10",
    "Closes #11"
  ].join("\n");

  assert.deepEqual(extractLinkedIssueNumbers(body, "K1NGD4VID/Mergekeeper-V2"), [11]);
});

test("returns no linked issues for an empty PR description", () => {
  assert.deepEqual(extractLinkedIssueNumbers(null, "K1NGD4VID/Mergekeeper-V2"), []);
  assert.deepEqual(extractLinkedIssueNumbers("", "K1NGD4VID/Mergekeeper-V2"), []);
});

test("rejects malformed repository names", () => {
  assert.throws(
    () => extractLinkedIssueNumbers("Fixes #42", "Mergekeeper-V2"),
    /owner\/name/
  );
});
