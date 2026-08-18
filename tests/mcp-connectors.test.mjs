import assert from "node:assert/strict";
import test from "node:test";

import {
  validateGitHubMcpProps,
  validateTelegramMcpProps
} from "../src/mcp/connector-props.ts";

test("accepts tenant-scoped GitHub connector props without an installation token", () => {
  assert.deepEqual(
    validateGitHubMcpProps({
      installationId: 123456,
      owner: "example-org",
      repository: "example-repo"
    }),
    {
      installationId: 123456,
      owner: "example-org",
      repository: "example-repo"
    }
  );
});

test("rejects secrets and malformed repository identity in GitHub connector props", () => {
  assert.throws(
    () => validateGitHubMcpProps({
      installationId: 123456,
      owner: "example-org",
      repository: "example-repo",
      token: "must-not-be-persisted"
    }),
    /must not contain credentials/
  );
  assert.throws(
    () => validateGitHubMcpProps({
      installationId: 123456,
      owner: "example-org/other",
      repository: "example-repo"
    }),
    /repository owner/
  );
});

test("accepts a positive Telegram chat ID and rejects invalid IDs", () => {
  assert.deepEqual(validateTelegramMcpProps({ chatId: 6276900263 }), {
    chatId: 6276900263
  });
  assert.throws(() => validateTelegramMcpProps({ chatId: 0 }), /positive integer/);
});
