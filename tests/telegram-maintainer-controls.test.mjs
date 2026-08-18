import assert from "node:assert/strict";
import test from "node:test";

import { parseMaintainerControl } from "../src/telegram/maintainer-controls.ts";

test("parses issue scope notes with optional repository qualification", () => {
  assert.deepEqual(parseMaintainerControl("issue #42 scope: Keep changes inside the D1 adapter."), {
    kind: "scope",
    repository: null,
    issueNumber: 42,
    note: "Keep changes inside the D1 adapter."
  });
  assert.deepEqual(parseMaintainerControl("AfriWage/AfriWage issue #42 scope: Only fix payroll export."), {
    kind: "scope",
    repository: "AfriWage/AfriWage",
    issueNumber: 42,
    note: "Only fix payroll export."
  });
});

test("parses PR hold, release, status, and issue priority controls", () => {
  assert.deepEqual(parseMaintainerControl("hold PR #73"), {
    kind: "hold",
    repository: null,
    pullRequestNumber: 73
  });
  assert.deepEqual(parseMaintainerControl("example/repo release hold #73"), {
    kind: "release",
    repository: "example/repo",
    pullRequestNumber: 73
  });
  assert.deepEqual(parseMaintainerControl("prioritize issue #42"), {
    kind: "prioritize",
    repository: null,
    issueNumber: 42
  });
  assert.deepEqual(parseMaintainerControl("example/repo status PR #73"), {
    kind: "status",
    repository: "example/repo",
    pullRequestNumber: 73
  });
});

test("rejects malformed, unsafe, and oversized controls", () => {
  assert.equal(parseMaintainerControl("issue #0 scope: invalid"), null);
  assert.equal(parseMaintainerControl("status PR #999999999999999999999"), null);
  assert.equal(parseMaintainerControl("issue #42 scope: " + "x".repeat(3001)), null);
  assert.equal(parseMaintainerControl("hold maybe #73"), null);
});
