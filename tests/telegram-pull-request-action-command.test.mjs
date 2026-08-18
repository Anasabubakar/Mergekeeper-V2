import assert from "node:assert/strict";
import test from "node:test";

import { parsePullRequestActionCommand } from "../src/telegram/pull-request-action-command.ts";

test("parses explicit maintainer merge and close commands", () => {
  assert.deepEqual(parsePullRequestActionCommand("owner/repo merge PR #73"), {
    kind: "merge",
    repository: "owner/repo",
    pullRequestNumber: 73
  });
  assert.deepEqual(parsePullRequestActionCommand("owner/repo close PR #73."), {
    kind: "close",
    repository: "owner/repo",
    pullRequestNumber: 73
  });
});

test("parses explicit maintainer PR comments and preserves body text", () => {
  assert.deepEqual(parsePullRequestActionCommand("owner/repo comment PR #73: Please add a regression test."), {
    kind: "comment",
    repository: "owner/repo",
    pullRequestNumber: 73,
    body: "Please add a regression test."
  });
});

test("rejects ambiguous or unsafe PR action text", () => {
  assert.equal(parsePullRequestActionCommand("hello"), null);
  assert.equal(parsePullRequestActionCommand("repo merge PR #73"), null);
  assert.equal(parsePullRequestActionCommand("owner/repo merge PR #0"), null);
  assert.equal(parsePullRequestActionCommand("owner/repo comment PR #73:"), null);
});
