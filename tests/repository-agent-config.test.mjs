import assert from "node:assert/strict";
import test from "node:test";

import { validateRepositoryAgentConfig } from "../src/agents/repository-agent-config.ts";

test("validates repository agent identity and tenant metadata", () => {
  assert.deepEqual(
    validateRepositoryAgentConfig({
      maintainerId: 7,
      repositoryId: 987654,
      githubInstallationId: 222333444,
      owner: "example-org",
      name: "example-repo",
      fullName: "example-org/example-repo",
      telegramChatId: 6276900263
    }),
    {
      maintainerId: 7,
      repositoryId: 987654,
      githubInstallationId: 222333444,
      owner: "example-org",
      name: "example-repo",
      fullName: "example-org/example-repo",
      telegramChatId: 6276900263
    }
  );
});

test("rejects repository agent identity mismatches", () => {
  assert.throws(
    () =>
      validateRepositoryAgentConfig({
        maintainerId: 7,
        repositoryId: 987654,
        githubInstallationId: 222333444,
        owner: "example-org",
        name: "example-repo",
        fullName: "other-org/example-repo",
        telegramChatId: 6276900263
      }),
    /full name must match/
  );
});
