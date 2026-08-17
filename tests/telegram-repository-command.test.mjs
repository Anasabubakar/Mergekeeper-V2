import assert from "node:assert/strict";
import test from "node:test";

import { parseRepositoryCommand } from "../src/telegram/repository-command.ts";

test("parses repository show and merge commands", () => {
  assert.deepEqual(parseRepositoryCommand("owner/repo show"), {
    repository: "owner/repo",
    action: "show"
  });
  assert.deepEqual(parseRepositoryCommand("owner/repo merge on"), {
    repository: "owner/repo",
    action: "merge",
    value: true
  });
  assert.deepEqual(parseRepositoryCommand("owner/repo merge off"), {
    repository: "owner/repo",
    action: "merge",
    value: false
  });
});

test("parses method and strictness commands case-insensitively", () => {
  assert.deepEqual(parseRepositoryCommand("Owner/Repo METHOD merge"), {
    repository: "Owner/Repo",
    action: "method",
    value: "merge"
  });
  assert.deepEqual(parseRepositoryCommand("owner/repo strictness strict"), {
    repository: "owner/repo",
    action: "strictness",
    value: "strict"
  });
  assert.deepEqual(parseRepositoryCommand("owner/repo strictness standard"), {
    repository: "owner/repo",
    action: "strictness",
    value: "standard"
  });
});

test("preserves custom guidance and parses guidance clear", () => {
  assert.deepEqual(
    parseRepositoryCommand(
      "owner/repo guidance Require regression tests for webhook behavior."
    ),
    {
      repository: "owner/repo",
      action: "guidance",
      value: "Require regression tests for webhook behavior."
    }
  );
  assert.deepEqual(parseRepositoryCommand("owner/repo guidance clear"), {
    repository: "owner/repo",
    action: "guidance",
    value: null
  });
});

test("rejects malformed or unsupported repository commands", () => {
  assert.equal(parseRepositoryCommand(null), null);
  assert.equal(parseRepositoryCommand("repo show"), null);
  assert.equal(parseRepositoryCommand("owner/repo merge yes"), null);
  assert.equal(parseRepositoryCommand("owner/repo method rebase"), null);
  assert.equal(parseRepositoryCommand("owner/repo strictness relaxed"), null);
  assert.equal(parseRepositoryCommand("owner/repo guidance"), null);
  assert.equal(parseRepositoryCommand(`owner/repo guidance ${"x".repeat(3001)}`), null);
});
