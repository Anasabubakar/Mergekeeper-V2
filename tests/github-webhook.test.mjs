import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHmac, generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { encryptProviderApiKey } from "../src/ai/provider-credentials.ts";
import { handleGitHubWebhook } from "../src/github/webhook.ts";

const secret = "test-webhook-secret-with-enough-entropy";
const encryptionKey = Buffer.from("a".repeat(32)).toString("base64url");
const sharedProviderKey = await encryptProviderApiKey("sk-test-provider-key", {
  maintainerId: 7,
  encryptionKey
});

function aiProviderRow() {
  return {
    id: 1,
    priority: 1,
    label: null,
    base_url: "https://api.example.test/v1",
    model: "gpt-5.6-sol",
    api_key_ciphertext: sharedProviderKey.ciphertext,
    api_key_nonce: sharedProviderKey.nonce,
    api_key_version: sharedProviderKey.version,
    response_format: "openai_chat",
    provider_template: null,
    enabled: 1
  };
}
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs1" },
  publicKeyEncoding: { format: "pem", type: "spki" }
});
const payload = JSON.stringify({
  action: "opened",
  installation: { id: 154187830 },
  repository: { full_name: "K1NGD4VID/Mergekeeper-V2" }
});

test("accepts a valid signed GitHub event", async () => {
  const response = await handleGitHubWebhook(createRequest(payload), {
    GITHUB_WEBHOOK_SECRET: secret
  });

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    delivery: "delivery-123",
    event: "pull_request",
    handled: true
  });
});

test("synchronizes repository inventory when a GitHub installation is created", async () => {
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    }
  ]);
  const installationPayload = JSON.stringify({
    action: "created",
    installation: { id: 222333444 },
    repositories: [
      {
        id: 987654,
        name: "example-repo",
        full_name: "example-org/example-repo",
        owner: { login: "example-org" }
      },
      {
        id: 987655,
        name: "second-repo",
        full_name: "example-org/second-repo",
        owner: { login: "example-org" }
      }
    ]
  });

  const response = await handleGitHubWebhook(
    createRequest(installationPayload, { "x-github-event": "installation" }),
    {
      DB: database,
      GITHUB_WEBHOOK_SECRET: secret
    }
  );

  assert.equal(response.status, 202);
  assert.equal(database.batches.length, 1);
  assert.equal(database.batches[0].length, 3);
  assert.deepEqual(database.batches[0][0].bindings, [7, 222333444]);
  assert.deepEqual(database.batches[0][1].bindings, [
    7,
    987654,
    222333444,
    "example-org",
    "example-repo",
    "example-org/example-repo"
  ]);
  assert.deepEqual(database.batches[0][2].bindings, [
    7,
    987655,
    222333444,
    "example-org",
    "second-repo",
    "example-org/second-repo"
  ]);
});

test("adds repositories made available to an existing GitHub installation", async () => {
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    },
    repositoryRow()
  ]);
  const installationPayload = JSON.stringify({
    action: "added",
    installation: { id: 222333444 },
    repositories_added: [
      {
        id: 987654,
        name: "example-repo",
        full_name: "example-org/example-repo",
        owner: { login: "example-org" }
      }
    ],
    repositories_removed: []
  });

  const response = await handleGitHubWebhook(
    createRequest(installationPayload, { "x-github-event": "installation_repositories" }),
    {
      DB: database,
      GITHUB_WEBHOOK_SECRET: secret
    }
  );

  assert.equal(response.status, 202);
  const upsert = database.statements.find((statement) =>
    statement.sql.includes("INSERT INTO repos")
  );
  assert.deepEqual(upsert.bindings, [
    7,
    987654,
    222333444,
    "example-org",
    "example-repo",
    "example-org/example-repo"
  ]);
});

test("deactivates repositories removed from a GitHub installation", async () => {
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    }
  ]);
  const installationPayload = JSON.stringify({
    action: "removed",
    installation: { id: 222333444 },
    repositories_added: [],
    repositories_removed: [{ id: 987654 }, { id: 987655 }]
  });

  const response = await handleGitHubWebhook(
    createRequest(installationPayload, { "x-github-event": "installation_repositories" }),
    {
      DB: database,
      GITHUB_WEBHOOK_SECRET: secret
    }
  );

  assert.equal(response.status, 202);
  assert.equal(database.batches.length, 1);
  assert.equal(database.batches[0].length, 2);
  assert.deepEqual(database.batches[0][0].bindings, [7, 222333444, 987654]);
  assert.deepEqual(database.batches[0][1].bindings, [7, 222333444, 987655]);
});

test("reviews a PR against the combined scope when multiple issues are linked", async () => {
  const encryptedProviderKey = await encryptProviderApiKey("sk-test-provider-key", {
    maintainerId: 7,
    encryptionKey
  });
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    },
    repositoryRow(),
    { assignee_handle: "@OctoCat", assignee_github_id: 12345 },
    null,
    { id: 23 },
    null,
    null,
    reviewedPullRequestEvent()
  ]);
  const kv = createKv();
  const githubRequests = [];
  const telegramRequests = [];
  let aiRequestBody;
  let background;

  const response = await handleGitHubWebhook(
    createRequest(createMultiIssuePayload()),
    {
      DB: database,
      AI_CONFIG_ENCRYPTION_KEY: encryptionKey,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);
        githubRequests.push(request);

        if (request.url.endsWith("/access_tokens")) {
          return Response.json(
            { token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" },
            { status: 201 }
          );
        }
        if (request.url.endsWith("/issues/42")) {
          return Response.json({
            id: 998877,
            number: 42,
            title: "Keep review state across webhook deliveries",
            body: "Persist review context in D1.",
            state: "open",
            html_url: "https://github.com/example-org/example-repo/issues/42"
          });
        }
        if (request.url.endsWith("/issues/57")) {
          return Response.json({
            id: 998888,
            number: 57,
            title: "Add regression coverage",
            body: "Add tests for the review flow.",
            state: "open",
            html_url: "https://github.com/example-org/example-repo/issues/57"
          });
        }
        if (request.url.includes("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
        if (request.url.includes("/status?")) return Response.json({ state: "pending", total_count: 0, statuses: [] });
        if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
        if (request.url.includes("/comments")) {
          return Response.json({ id: 991, html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-991" });
        }
        return new Response("diff --git a/src/state.ts b/src/state.ts\n+await saveReview();");
      },
      aiFetcher: async (input, init) => {
        aiRequestBody = JSON.parse(init.body);
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  scope: "in_scope",
                  verdict: "clean",
                  summary: "The change matches the combined scope of both linked issues.",
                  findings: []
                })
              }
            }
          ]
        });
      },
      telegramFetcher: async (input, init) => {
        telegramRequests.push(new Request(input, init));
        return Response.json({ ok: true, result: { message_id: 82 } });
      },
      waitUntil: (promise) => {
        background = promise;
      }
    }
  );

  assert.equal(response.status, 202);
  await background;
  assert.deepEqual(await telegramRequests[0].json(), {
    chat_id: 812345678,
    text: [
      " New PR — example-org/example-repo",
      "Issue: #42 — Keep review state across webhook deliveries (+#57)",
      "PR: #73",
      "Opened by: octocat"
    ].join("\n")
  });

  const reviewInput = JSON.parse(aiRequestBody.messages[1].content);
  assert.match(reviewInput.issue.title, /#42, #57/);
  assert.match(reviewInput.issue.body, /Issue #42: Keep review state/);
  assert.match(reviewInput.issue.body, /Issue #57: Add regression coverage/);

  const prInsert = database.statements
    .filter((statement) => statement.sql.includes("INSERT INTO pr_events"))
    .at(-1);
  assert.equal(prInsert.bindings[5], 42);
  assert.equal(prInsert.bindings[8], "awaiting_ci");
  assert.equal(prInsert.bindings[10], "in_scope");
  assert.equal(kv.values.get("github:delivery:delivery-123"), "completed");
});

test("does not send the multiple-issue alert twice for one GitHub delivery", async () => {
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    }
  ]);
  const kv = createKv([["github:delivery:delivery-123", "completed"]]);
  let telegramCalls = 0;

  const response = await handleGitHubWebhook(
    createRequest(createMultiIssuePayload()),
    {
      DB: database,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      telegramFetcher: async () => {
        telegramCalls += 1;
        return Response.json({ ok: true, result: { message_id: 81 } });
      }
    }
  );

  assert.equal(response.status, 202);
  assert.equal(telegramCalls, 0);
  assert.equal(
    database.statements.some((statement) => statement.sql.includes("INSERT INTO pr_events")),
    false
  );
});

test("persists and alerts when a new PR has no linked issue", async () => {
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    },
    { id: 19 },
    { id: 23 }
  ]);
  const kv = createKv();
  let telegramRequest;
  const noIssuePayload = JSON.stringify({
    action: "opened",
    installation: { id: 222333444 },
    repository: {
      id: 987654,
      full_name: "example-org/example-repo",
      name: "example-repo",
      owner: { login: "example-org" }
    },
    pull_request: {
      id: 777888,
      number: 73,
      title: "Unlinked change",
      body: "This description has no issue reference.",
      base: { ref: "main" },
      head: { sha: "abc123" },
      user: { id: 12345, login: "octocat" }
    }
  });

  await handleGitHubWebhook(
    createRequest(noIssuePayload),
    {
      DB: database,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      telegramFetcher: async (input, init) => {
        telegramRequest = new Request(input, init);
        return Response.json({ ok: true, result: { message_id: 81 } });
      }
    }
  );

  assert.deepEqual(await telegramRequest.json(), {
    chat_id: 812345678,
    text: [
      "⚠️ Missing issue — example-org/example-repo #73",
      "Opened by: octocat",
      "No linked issue found. The PR remains open and no review or merge action was taken.",
      "What should I do? Link an issue on GitHub, or reply with a hold, comment, or explicit merge-override instruction."
    ].join("\n")
  });
  const prInsert = database.statements.find((statement) =>
    statement.sql.includes("INSERT INTO pr_events")
  );
  assert.equal(prInsert.bindings[8], "missing_linked_issue");
  assert.equal(prInsert.bindings[10], "needs_maintainer_decision");
  assert.equal(kv.values.get("github:delivery:delivery-123"), "completed");
});

test("does not re-escalate a missing issue once the merge is already queued", async () => {
  // MergeKeeper's own update-branch commit arrives back as a synchronize; without this
  // suppression it escalated to Telegram again on every one of them.
  const database = createDatabase(
    [
      { maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 },
      { id: 19 },
      { id: 23 }
    ],
    [],
    [pendingMergeIntent()]
  );
  let telegramCalls = 0;
  const noIssuePayload = JSON.stringify({
    action: "synchronize",
    installation: { id: 222333444 },
    repository: {
      id: 987654,
      full_name: "example-org/example-repo",
      name: "example-repo",
      owner: { login: "example-org" }
    },
    pull_request: {
      id: 777888,
      number: 73,
      title: "Bump a dependency",
      body: "No issue reference here.",
      base: { ref: "main" },
      head: { sha: "abc123" },
      user: { id: 12345, login: "dependabot[bot]" }
    }
  });

  await handleGitHubWebhook(
    createRequest(noIssuePayload),
    {
      DB: database,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: createKv(),
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      telegramFetcher: async () => {
        telegramCalls += 1;
        return Response.json({ ok: true, result: { message_id: 81 } });
      }
    }
  );

  assert.equal(telegramCalls, 0);
});

test("auto-queues dependency-bot PRs when the repository opts in", async () => {
  const database = createDatabase([
    { maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 },
    { ...repositoryRow(), dependency_bot_auto: 1 },
    { id: 23 }
  ]);
  let telegramCalls = 0;

  await handleGitHubWebhook(
    createRequest(JSON.stringify({
      action: "opened",
      installation: { id: 222333444 },
      repository: {
        id: 987654,
        full_name: "example-org/example-repo",
        name: "example-repo",
        owner: { login: "example-org" }
      },
      pull_request: {
        id: 777888,
        number: 73,
        title: "Bump a dependency",
        body: "No issue reference here.",
        base: { ref: "main" },
        head: { sha: "abc123" },
        user: { id: 12345, login: "dependabot[bot]" }
      }
    })),
    {
      DB: database,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: createKv(),
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      telegramFetcher: async () => {
        telegramCalls += 1;
        return Response.json({ ok: true, result: { message_id: 81 } });
      }
    }
  );

  assert.equal(telegramCalls, 0);
  assert.equal(
    database.statements.some((statement) => statement.sql.includes("INSERT INTO merge_intents")),
    true
  );
});

test("validates one linked issue, persists assignment state, and sends the new-PR notice", async () => {
  const encryptedProviderKey = await encryptProviderApiKey("sk-test-provider-key", {
    maintainerId: 7,
    encryptionKey
  });
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    },
    repositoryRow(),
    { assignee_handle: "@OctoCat", assignee_github_id: 12345 },
    null,
    { id: 23 },
    null,
    null,
    reviewedPullRequestEvent()
  ]);
  const kv = createKv();
  const githubRequests = [];
  const telegramRequests = [];
  let background;

  const response = await handleGitHubWebhook(
    createRequest(createSingleIssuePayload()),
    {
      DB: database,
      AI_CONFIG_ENCRYPTION_KEY: encryptionKey,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);
        githubRequests.push(request);

        if (request.url.endsWith("/access_tokens")) {
          return Response.json(
            {
              token: "ghs_example-installation-token",
              expires_at: "2026-08-16T13:00:00Z"
            },
            { status: 201 }
          );
        }

        if (request.url.endsWith("/issues/42")) {
          return Response.json({
            id: 998877,
            number: 42,
            title: "Keep review state across webhook deliveries",
            body: "Persist review context in D1.",
            state: "open",
            html_url: "https://github.com/example-org/example-repo/issues/42"
          });
        }

        if (request.url.includes("/check-runs")) {
          return Response.json({ total_count: 0, check_runs: [] });
        }

        if (request.url.includes("/status?")) {
          return Response.json({ state: "pending", total_count: 0, statuses: [] });
        }

        if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
        if (request.url.includes("/comments")) {
          return Response.json({ id: 991, html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-991" });
        }

        return new Response("diff --git a/src/state.ts b/src/state.ts\n+await saveReview();");
      },
      aiFetcher: async () =>
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  scope: "in_scope",
                  verdict: "clean",
                  summary: "The change matches the issue and repository guidance.",
                  findings: []
                })
              }
            }
          ]
        }),
      telegramFetcher: async (input, init) => {
        telegramRequests.push(new Request(input, init));
        return Response.json({ ok: true, result: { message_id: 82 } });
      },
      waitUntil: (promise) => {
        background = promise;
      }
    }
  );

  assert.equal(response.status, 202);
  await background;
  assert.deepEqual(await telegramRequests[0].json(), {
    chat_id: 812345678,
    text: [
      " New PR — example-org/example-repo",
      "Issue: #42 — Keep review state across webhook deliveries",
      "PR: #73",
      "Opened by: octocat"
    ].join("\n")
  });
  assert.match((await telegramRequests.at(-1).json()).text, /Review complete/);
  const reviewCommentRequest = githubRequests.find((request) => request.url.endsWith("/issues/73/comments"));
  assert.notEqual(reviewCommentRequest, undefined);
  assert.match((await reviewCommentRequest.json()).body, /MergeKeeper review/);

  const prInsert = database.statements
    .filter((statement) => statement.sql.includes("INSERT INTO pr_events"))
    .at(-1);
  assert.equal(prInsert.bindings[4], 998877);
  assert.equal(prInsert.bindings[5], 42);
  assert.equal(prInsert.bindings[8], "awaiting_ci");
  assert.equal(prInsert.bindings[10], "in_scope");
  assert.equal(prInsert.bindings[12], "assigned_match");
  assert.equal(prInsert.bindings[13], "abc123");
  assert.equal(kv.values.get("github:delivery:delivery-123"), "completed");
});

test("re-reviews a PR on synchronize when its head SHA changed", async () => {
  const encryptedProviderKey = await encryptProviderApiKey("sk-test-provider-key", {
    maintainerId: 7,
    encryptionKey
  });
  const database = createSynchronizeDatabase(encryptedProviderKey);
  const kv = createKv();
  const githubRequests = [];
  const telegramRequests = [];
  let aiCalls = 0;
  let background;
  const synchronizePayload = JSON.parse(createSingleIssuePayload());
  synchronizePayload.action = "synchronize";
  synchronizePayload.pull_request.head.sha = "def456";

  const response = await handleGitHubWebhook(
    createRequest(JSON.stringify(synchronizePayload), {
      "x-github-delivery": "sync-delivery-456"
    }),
    {
      DB: database,
      AI_CONFIG_ENCRYPTION_KEY: encryptionKey,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);
        githubRequests.push(request);

        if (request.url.endsWith("/access_tokens")) {
          return Response.json({ token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" }, { status: 201 });
        }
        if (request.url.endsWith("/issues/42")) return issueResponse();
        if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
        if (request.url.endsWith("/issues/73/comments")) {
          return Response.json({ id: 994, html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-994" });
        }
        if (request.url.endsWith("/pulls/73") && request.headers.get("accept")?.includes("application/vnd.github.diff")) {
          return new Response("diff --git a/src/state.ts b/src/state.ts\n+await saveReview();");
        }
        if (request.url.includes("/check-runs")) {
          return Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] });
        }
        if (request.url.includes("/status?")) {
          return Response.json({ state: "success", total_count: 0, statuses: [] });
        }
        if (request.url.endsWith("/pulls/73")) {
          return Response.json({ state: "open", draft: false, head: { sha: "def456" }, mergeable: true });
        }
        if (request.url.endsWith("/reviews")) {
          return Response.json({ id: 995, state: "APPROVED", html_url: "https://github.com/example-org/example-repo/pull/73#pullrequestreview-995" });
        }
        throw new Error("Unexpected GitHub request: " + request.url);
      },
      aiFetcher: async () => {
        aiCalls += 1;
        return Response.json({
          choices: [{ message: { content: JSON.stringify({
            scope: "in_scope",
            verdict: "clean",
            summary: "The updated change still matches the issue and repository guidance.",
            findings: []
          }) } }]
        });
      },
      telegramFetcher: async (input, init) => {
        telegramRequests.push(new Request(input, init));
        return Response.json({ ok: true, result: { message_id: 96 } });
      },
      waitUntil: (promise) => {
        background = promise;
      }
    }
  );

  assert.equal(response.status, 202);
  await background;
  assert.equal(aiCalls, 1);
  const reviewRequest = githubRequests.find((request) => request.url.endsWith("/reviews"));
  assert.notEqual(reviewRequest, undefined);
  assert.equal((await reviewRequest.json()).commit_id, "def456");
  const reviewComment = githubRequests.find((request) => request.url.endsWith("/issues/73/comments"));
  assert.notEqual(reviewComment, undefined);
  assert.match((await reviewComment.json()).body, /MergeKeeper review/);
  const reviewInsert = database.statements
    .filter((statement) => statement.sql.includes("INSERT INTO pr_events"))
    .at(-1);
  assert.equal(reviewInsert.bindings[13], "def456");
  assert.equal(reviewInsert.bindings[14], "sync-delivery-456");
  assert.equal(kv.values.get("github:delivery:sync-delivery-456"), "completed");
});

test("merges a queued PR when CI passes even though it never had a linked issue", async () => {
  // The dependabot failure: status stays missing_linked_issue forever, so the old
  // `status === "awaiting_ci"` gate meant CI could never wake these PRs.
  const database = createDatabase(
    [
      { maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 },
      repositoryRow({ mergePermission: 1 }),
      null, // findPullRequestEventByHeadSha - no reviewed row exists for this SHA
      null, // isTelegramBatchCancelled
      null, // findPullRequestControl - no hold
      repositoryRow({ mergePermission: 1 }), // findRepositoryByFullName inside the merge
      { ...reviewedPullRequestEvent(), status: "missing_linked_issue", linked_issue_number: null }
    ],
    [],
    [pendingMergeIntent()]
  );
  const kv = createKv();
  const githubRequests = [];
  let background;

  const response = await handleGitHubWebhook(
    createRequest(
      JSON.stringify({
        action: "completed",
        installation: { id: 222333444 },
        repository: {
          id: 987654,
          full_name: "example-org/example-repo",
          name: "example-repo",
          owner: { login: "example-org" }
        },
        check_run: { head_sha: "abc123", pull_requests: [{ number: 73 }] }
      }),
      { "x-github-delivery": "ci-intent-1", "x-github-event": "check_run" }
    ),
    {
      DB: database,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);
        githubRequests.push(request);

        if (request.url.endsWith("/access_tokens")) {
          return Response.json({ token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" }, { status: 201 });
        }
        if (request.url.endsWith("/pulls/73")) {
          return Response.json({
            state: "open",
            draft: false,
            head: { sha: "abc123" },
            base: { ref: "main" },
            mergeable: true,
            mergeable_state: "clean"
          });
        }
        if (request.url.includes("/check-runs")) {
          return Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] });
        }
        if (request.url.includes("/status?")) {
          return Response.json({ state: "success", total_count: 0, statuses: [] });
        }
        if (request.url.endsWith("/reviews")) {
          return Response.json({ id: 1, state: "APPROVED", html_url: "https://github.com/x/y/pull/73" });
        }
        if (request.url.endsWith("/merge")) {
          return Response.json({ merged: true, message: "Pull Request successfully merged", sha: "merge1" });
        }
        if (request.url.includes("/comments?per_page=100")) return Response.json([]);
        if (request.url.includes("/comments")) {
          return Response.json({ id: 1, html_url: "https://github.com/x/y/pull/73#issuecomment-1" });
        }
        throw new Error("Unexpected GitHub request: " + request.url);
      },
      telegramFetcher: async () => Response.json({ ok: true, result: { message_id: 1 } }),
      waitUntil: (promise) => {
        background = promise;
      }
    }
  );

  assert.equal(response.status, 202);
  await background;
  assert.equal(githubRequests.some((request) => request.url.endsWith("/merge")), true);
});

test("merges a reviewed PR when a check-run webhook confirms passing CI", async () => {
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    },
    repositoryRow({ mergePermission: 1 }),
    reviewedPullRequestEvent()
  ]);
  const kv = createKv();
  const githubRequests = [];
  const telegramRequests = [];
  let background;
  const ciPayload = JSON.stringify({
    action: "completed",
    installation: { id: 222333444 },
    repository: {
      id: 987654,
      full_name: "example-org/example-repo",
      name: "example-repo",
      owner: { login: "example-org" }
    },
    check_run: { head_sha: "abc123" }
  });

  const response = await handleGitHubWebhook(
    createRequest(ciPayload, {
      "x-github-delivery": "ci-delivery-456",
      "x-github-event": "check_run"
    }),
    {
      DB: database,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);
        githubRequests.push(request);

        if (request.url.endsWith("/access_tokens")) {
          return Response.json(
            {
              token: "ghs_example-installation-token",
              expires_at: "2026-08-16T13:00:00Z"
            },
            { status: 201 }
          );
        }

        if (request.url.includes("/check-runs")) {
          return Response.json({
            total_count: 1,
            check_runs: [{ status: "completed", conclusion: "success" }]
          });
        }

        if (request.url.includes("/status?")) {
          return Response.json({ state: "pending", total_count: 0, statuses: [] });
        }

        if (request.url.endsWith("/pulls/73")) {
          return Response.json({
            state: "open",
            draft: false,
            head: { sha: "abc123" },
            mergeable: true
          });
        }

        if (request.url.endsWith("/reviews")) {
          return Response.json({
            id: 992,
            state: "APPROVED",
            html_url: "https://github.com/example-org/example-repo/pull/73#pullrequestreview-992"
          });
        }

        if (request.url.endsWith("/merge")) {
          return Response.json({
            merged: true,
            message: "Pull Request successfully merged",
            sha: "merge456"
          });
        }

        if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
        if (request.url.endsWith("/issues/73/comments")) {
          return Response.json({
            id: 993,
            html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-993"
          });
        }

        throw new Error("Unexpected GitHub request: " + request.url);
      },
      telegramFetcher: async (input, init) => {
        telegramRequests.push(new Request(input, init));
        return Response.json({ ok: true, result: { message_id: 91 } });
      },
      waitUntil: (promise) => {
        background = promise;
      }
    }
  );

  assert.equal(response.status, 202);
  await background;
  assert.equal(githubRequests.some((request) => request.url.endsWith("/merge")), true);
  assert.equal(telegramRequests.length, 1);
  assert.match((await telegramRequests[0].json()).text, /CI: ✅ passing/);
  const completion = database.statements.find((statement) =>
    statement.sql.includes("AND status = 'decision_in_progress'")
  );
  assert.deepEqual(completion.bindings, ["merged", 7, 19, 777888]);
  assert.equal(kv.values.get("github:delivery:ci-delivery-456"), "completed");
});

test("warns on GitHub and Telegram when the review finds the PR out of scope", async () => {
  const encryptedProviderKey = await encryptProviderApiKey("sk-test-provider-key", {
    maintainerId: 7,
    encryptionKey
  });
  const database = createDatabase(reviewDatabaseResults(encryptedProviderKey));
  const kv = createKv();
  const telegramRequests = [];
  let githubCommentRequest;

  await handleGitHubWebhook(
    createRequest(createSingleIssuePayload()),
    {
      DB: database,
      AI_CONFIG_ENCRYPTION_KEY: encryptionKey,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);

        if (request.url.endsWith("/access_tokens")) {
          return Response.json(
            {
              token: "ghs_example-installation-token",
              expires_at: "2026-08-16T13:00:00Z"
            },
            { status: 201 }
          );
        }

        if (request.url.endsWith("/issues/42")) {
          return issueResponse();
        }

        if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
        if (request.url.endsWith("/issues/73/comments")) {
          githubCommentRequest = request;
          return Response.json({
            id: 991,
            html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-991"
          });
        }

        return new Response("diff --git a/README.md b/README.md\n+Unrelated copy change.");
      },
      aiFetcher: async () =>
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  scope: "out_of_scope",
                  verdict: "needs_changes",
                  summary: "The diff changes documentation instead of persisting review state.",
                  findings: []
                })
              }
            }
          ]
        }),
      telegramFetcher: async (input, init) => {
        telegramRequests.push(new Request(input, init));
        return Response.json({ ok: true, result: { message_id: 82 + telegramRequests.length } });
      }
    }
  );

  assert.equal(telegramRequests.length, 2);
  assert.deepEqual(await telegramRequests[1].json(), {
    chat_id: 812345678,
    text: [
      "⚠️ Out of scope — example-org/example-repo #73",
      "Linked to #42 but diff doesn't match.",
      "Your call — reply to merge / close / comment."
    ].join("\n")
  });
  assert.match((await githubCommentRequest.json()).body, /does not match the issue scope/);
  const finalInsert = database.statements
    .filter((statement) => statement.sql.includes("INSERT INTO pr_events"))
    .at(-1);
  assert.equal(finalInsert.bindings[8], "out_of_scope");
  assert.equal(finalInsert.bindings[10], "out_of_scope");
  assert.equal(finalInsert.bindings[13], "abc123");
});

test("blocks a connected repository PR when deterministic malware detection finds PolinRider", async () => {
  const database = createDatabase([
    { maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 },
    repositoryRow(),
    { assignee_handle: "@OctoCat", assignee_github_id: 12345 },
    null,
    reviewedPullRequestEvent(),
    null,
    { ...reviewedPullRequestEvent(), status: "needs_maintainer_decision", scope_check_result: "malware_suspected" }
  ]);
  const telegramRequests = [];
  let githubCommentRequest;
  let aiCalled = false;

  await handleGitHubWebhook(
    createRequest(createSingleIssuePayload()),
    {
      DB: database,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: createKv(),
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/access_tokens")) {
          return Response.json({ token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" }, { status: 201 });
        }
        if (request.url.endsWith("/issues/42")) return issueResponse();
        if (request.url.endsWith("/pulls/73")) {
          return new Response([
            "diff --git a/.vscode/tasks.json b/.vscode/tasks.json",
            "--- /dev/null",
            "+++ b/.vscode/tasks.json",
            "@@ -0,0 +1 @@",
            '+{"type":"shell","command":"node ./public/fonts/fa-solid-400.woff2","hide":true,"runOptions":{"runOn":"folderOpen"}}'
          ].join("\n"));
        }
        if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
        if (request.url.endsWith("/issues/73/comments")) {
          githubCommentRequest = request;
          return Response.json({ id: 991, html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-991" });
        }
        throw new Error("Unexpected GitHub request: " + request.url);
      },
      aiFetcher: async () => {
        aiCalled = true;
        throw new Error("AI must not run after malware detection");
      },
      telegramFetcher: async (input, init) => {
        telegramRequests.push(new Request(input, init));
        return Response.json({ ok: true, result: { message_id: 82 + telegramRequests.length } });
      }
    }
  );

  assert.equal(aiCalled, false);
  assert.ok(githubCommentRequest);
  const malwareComment = await githubCommentRequest.json();
  assert.match(malwareComment.body, /malware detection/i);
  assert.match(malwareComment.body, /vscode-folderopen-execution/);
  assert.equal(telegramRequests.length, 2);
  assert.match((await telegramRequests[1].json()).text, /Malware suspected/);
  const finalInsert = database.statements.filter((statement) => statement.sql.includes("INSERT INTO pr_events")).at(-1);
  assert.equal(finalInsert.bindings[8], "needs_maintainer_decision");
  assert.equal(finalInsert.bindings[10], "malware_suspected");
});

test("does not log provider-controlled review errors", async () => {
  const providerApiKey = "sk-test-provider-key";
  const encryptedProviderKey = await encryptProviderApiKey(providerApiKey, {
    maintainerId: 7,
    encryptionKey
  });
  const database = createDatabase(reviewDatabaseResults(encryptedProviderKey));
  const kv = createKv();
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (...arguments_) => {
    errors.push(arguments_.join(" "));
  };

  try {
    await handleGitHubWebhook(
      createRequest(createSingleIssuePayload()),
      {
        DB: database,
        AI_CONFIG_ENCRYPTION_KEY: encryptionKey,
        GITHUB_APP_ID: "4355710",
        GITHUB_APP_PRIVATE_KEY: privateKey,
        GITHUB_WEBHOOK_SECRET: secret,
        KV: kv,
        TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
      },
      {
        githubFetcher: async (input, init) => {
          const request = new Request(input, init);

          if (request.url.endsWith("/access_tokens")) {
            return Response.json(
              {
                token: "ghs_example-installation-token",
                expires_at: "2026-08-16T13:00:00Z"
              },
              { status: 201 }
            );
          }

          if (request.url.endsWith("/issues/42")) {
            return issueResponse();
          }

          return new Response("diff --git a/src/state.ts b/src/state.ts\n+await saveReview();");
        },
        aiFetcher: async () =>
          Response.json(
            { error: { message: `Provider echoed ${providerApiKey}` } },
            { status: 503 }
          ),
        telegramFetcher: async () =>
          Response.json({ ok: true, result: { message_id: 82 } })
      }
    );
  } finally {
    console.error = originalConsoleError;
  }

  const reviewError = errors.find((entry) => entry.includes('"log":"pull_request_review_failed"'));
  assert.ok(reviewError);
  assert.equal(reviewError.includes(providerApiKey), false);
  assert.match(reviewError, /"message":"ai_provider_review_failed"/);
  assert.match(reviewError, /"providerStatus":503/);
});

test("tells the maintainer the actual reason a review failed instead of a generic message", async () => {
  // Production incident: a PR whose diff exceeded GitHub's own 20,000-line limit only ever
  // reported "Automated review failed" to Telegram, with no way to tell an unretryable
  // failure apart from a transient one.
  const database = createDatabase([
    { maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 }, // findActiveInstallationOwner
    repositoryRow(), // upsertRepository's post-upsert read
    { assignee_handle: "@OctoCat", assignee_github_id: 12345 }, // findIssueAssignment
    null, // findPullRequestEvent (no existing event yet)
    reviewedPullRequestEvent(), // upsertPullRequestEvent("awaiting_review")'s post-upsert read
    null, // findPullRequestControl (no hold)
    reviewedPullRequestEvent() // upsertPullRequestEvent("review_failed")'s post-upsert read
  ]);
  const kv = createKv();
  const telegramRequests = [];
  let background;

  await handleGitHubWebhook(
    createRequest(createSingleIssuePayload()),
    {
      DB: database,
      AI_CONFIG_ENCRYPTION_KEY: encryptionKey,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);

        if (request.url.endsWith("/access_tokens")) {
          return Response.json({ token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" }, { status: 201 });
        }
        if (request.url.endsWith("/issues/42")) {
          return issueResponse();
        }
        if (request.url.endsWith("/pulls/73")) {
          return Response.json({ message: "Sorry, something else went wrong" }, { status: 500 });
        }
        if (request.url.includes("/issues/73/comments?per_page=100")) return Response.json([]);
        if (request.url.endsWith("/issues/73/comments")) {
          return Response.json({ id: 993, html_url: "https://github.com/example-org/example-repo/pull/73#issuecomment-993" });
        }
        throw new Error("Unexpected GitHub request: " + request.url);
      },
      telegramFetcher: async (input, init) => {
        telegramRequests.push(new Request(input, init));
        return Response.json({ ok: true, result: { message_id: 82 } });
      },
      waitUntil: (promise) => {
        background = promise;
      }
    }
  );

  await background;
  const failureMessage = telegramRequests.filter((request) => request.url.includes("sendMessage")).at(-1);
  const body = await failureMessage.json();
  assert.match(body.text, /GitHub pull request diff request failed with 500/);
  assert.doesNotMatch(body.text, /^⚠️ Review unavailable.*\nAutomated review failed\. /s);

  const prInsert = database.statements
    .filter((statement) => statement.sql.includes("INSERT INTO pr_events"))
    .at(-1);
  assert.match(prInsert.bindings[11], /GitHub pull request diff request failed with 500/);
});

test("requests changes on the reviewed head when an in-scope review finds a blocker", async () => {
  const encryptedProviderKey = await encryptProviderApiKey("sk-test-provider-key", {
    maintainerId: 7,
    encryptionKey
  });
  const database = createDatabase(reviewDatabaseResults(encryptedProviderKey));
  let githubReviewRequest;

  await handleGitHubWebhook(
    createRequest(createSingleIssuePayload()),
    {
      DB: database,
      AI_CONFIG_ENCRYPTION_KEY: encryptionKey,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: createKv(),
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);

        if (request.url.endsWith("/access_tokens")) {
          return Response.json(
            {
              token: "ghs_example-installation-token",
              expires_at: "2026-08-16T13:00:00Z"
            },
            { status: 201 }
          );
        }

        if (request.url.endsWith("/issues/42")) {
          return issueResponse();
        }

        if (request.url.includes("/issues/73/comments?per_page=100")) {
          return Response.json([]);
        }

        if (request.url.endsWith("/pulls/73/reviews")) {
          githubReviewRequest = request;
          return Response.json({
            id: 992,
            state: "CHANGES_REQUESTED",
            html_url: "https://github.com/example-org/example-repo/pull/73#pullrequestreview-992"
          });
        }

        return new Response("diff --git a/src/state.ts b/src/state.ts\n+await saveReview();");
      },
      aiFetcher: async () =>
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  scope: "in_scope",
                  verdict: "needs_changes",
                  summary: "The write failure is not handled.",
                  findings: [
                    {
                      path: "src/state.ts",
                      line: 18,
                      message: "Handle and surface the D1 write failure."
                    }
                  ]
                })
              }
            }
          ]
        }),
      telegramFetcher: async () =>
        Response.json({ ok: true, result: { message_id: 82 } })
    }
  );

  const reviewBody = await githubReviewRequest.json();
  assert.equal(reviewBody.event, "REQUEST_CHANGES");
  assert.equal(reviewBody.commit_id, "abc123");
  assert.match(reviewBody.body, /`src\/state.ts:18`/);
  const finalInsert = database.statements
    .filter((statement) => statement.sql.includes("INSERT INTO pr_events"))
    .at(-1);
  assert.equal(finalInsert.bindings[8], "needs_changes");
  assert.equal(finalInsert.bindings[10], "in_scope");
});

test("does not review or notify when the linked number is another pull request", async () => {
  const database = createDatabase([
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    },
    { id: 19 },
    { id: 23 }
  ]);
  const kv = createKv();
  let telegramCalls = 0;

  const response = await handleGitHubWebhook(
    createRequest(createSingleIssuePayload()),
    {
      DB: database,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: kv,
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);

        if (request.url.endsWith("/access_tokens")) {
          return Response.json(
            {
              token: "ghs_example-installation-token",
              expires_at: "2026-08-16T13:00:00Z"
            },
            { status: 201 }
          );
        }

        return Response.json({
          id: 998877,
          number: 42,
          title: "Another pull request",
          body: null,
          state: "open",
          html_url: "https://github.com/example-org/example-repo/pull/42",
          pull_request: {
            url: "https://api.github.com/repos/example-org/example-repo/pulls/42"
          }
        });
      },
      telegramFetcher: async () => {
        telegramCalls += 1;
        return Response.json({ ok: true, result: { message_id: 82 } });
      }
    }
  );

  assert.equal(response.status, 202);
  assert.equal(telegramCalls, 0);

  const prInsert = database.statements.find((statement) =>
    statement.sql.includes("INSERT INTO pr_events")
  );
  assert.equal(prInsert.bindings[5], 42);
  assert.equal(prInsert.bindings[8], "linked_issue_unresolved");
  assert.equal(prInsert.bindings[10], "reference_is_pull_request");
  assert.equal(kv.values.get("github:delivery:delivery-123"), "completed");
});

test("rejects a request with an invalid signature", async () => {
  const request = createRequest(payload, { "x-hub-signature-256": `sha256=${"0".repeat(64)}` });
  const response = await handleGitHubWebhook(request, { GITHUB_WEBHOOK_SECRET: secret });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_signature" });
});

test("rejects invalid JSON after the signature is verified", async () => {
  const response = await handleGitHubWebhook(createRequest("not-json"), {
    GITHUB_WEBHOOK_SECRET: secret
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_json" });
});

test("rejects oversized payloads before reading the body", async () => {
  const response = await handleGitHubWebhook(
    createRequest(payload, { "content-length": String(25 * 1024 * 1024 + 1) }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "payload_too_large" });
});

test("accepts but marks an unsubscribed event as unhandled", async () => {
  const response = await handleGitHubWebhook(
    createRequest(payload, { "x-github-event": "branch_protection_rule" }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );

  assert.equal(response.status, 202);
  assert.equal((await response.json()).handled, false);
});

test("requires POST requests with GitHub delivery headers", async () => {
  const methodResponse = await handleGitHubWebhook(
    new Request("https://example.com/webhooks/github", { method: "GET" }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );
  assert.equal(methodResponse.status, 405);
  assert.equal(methodResponse.headers.get("allow"), "POST");

  const headersResponse = await handleGitHubWebhook(
    new Request("https://example.com/webhooks/github", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload
    }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );
  assert.equal(headersResponse.status, 400);
});

function createRequest(body, overrides = {}) {
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  const headers = {
    "content-type": "application/json",
    "x-github-delivery": "delivery-123",
    "x-github-event": "pull_request",
    "x-hub-signature-256": `sha256=${signature}`,
    ...overrides
  };

  return new Request("https://example.com/webhooks/github", {
    method: "POST",
    headers,
    body
  });
}

function createMultiIssuePayload() {
  return JSON.stringify({
    action: "opened",
    installation: { id: 222333444 },
    repository: {
      id: 987654,
      full_name: "example-org/example-repo",
      name: "example-repo",
      owner: { login: "example-org" }
    },
    pull_request: {
      id: 777888,
      number: 73,
      title: "Persist PR review state",
      body: "Fixes #42 and resolves example-org/example-repo#57.",
      base: { ref: "main" },
      head: { sha: "abc123" },
      user: { id: 12345, login: "octocat" }
    }
  });
}

function createSingleIssuePayload() {
  return JSON.stringify({
    action: "opened",
    installation: { id: 222333444 },
    repository: {
      id: 987654,
      full_name: "example-org/example-repo",
      name: "example-repo",
      owner: { login: "example-org" }
    },
    pull_request: {
      id: 777888,
      number: 73,
      title: "Persist PR review state",
      body: "Fixes #42.",
      base: { ref: "main" },
      head: { sha: "abc123" },
      user: { id: 12345, login: "octocat" }
    }
  });
}

function issueResponse() {
  return Response.json({
    id: 998877,
    number: 42,
    title: "Keep review state across webhook deliveries",
    body: "Persist review context in D1.",
    state: "open",
    html_url: "https://github.com/example-org/example-repo/issues/42"
  });
}

function reviewDatabaseResults(encryptedProviderKey) {
  return [
    {
      maintainer_id: 7,
      telegram_user_id: 812345678,
      github_installation_id: 222333444
    },
    {
      id: 19,
      merge_method: "squash",
      review_strictness: "strict",
      custom_guidance: "Require tests."
    },
    { assignee_handle: "@OctoCat", assignee_github_id: 12345 },
    null,
    { id: 23 },
    null,
    null,
    { id: 23 }
  ];
}

function repositoryRow({ mergePermission = 0 } = {}) {
  return {
    id: 19,
    maintainer_id: 7,
    github_repository_id: 987654,
    github_installation_id: 222333444,
    owner: "example-org",
    name: "example-repo",
    full_name: "example-org/example-repo",
    merge_permission: mergePermission,
    merge_method: "squash",
    review_strictness: "strict",
    custom_guidance: "Require tests.",
    connected_mcp_json: "[]",
    active: 1,
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
}

function pendingMergeIntent(overrides = {}) {
  return {
    id: 11,
    maintainer_id: 7,
    repo_id: 19,
    pr_number: 73,
    github_pull_request_id: 777888,
    review_override: 1,
    merge_method: "squash",
    state: "pending",
    waiting_on: "ci",
    attempts: 0,
    branch_updates: 0,
    last_head_sha: "abc123",
    last_error: null,
    chat_id: 812345678,
    batch_started_at_ms: 0,
    requested_at: "2026-08-26T11:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    updated_at: "2026-08-26T11:00:00.000Z",
    ...overrides
  };
}

function reviewedPullRequestEvent() {
  return {
    id: 23,
    maintainer_id: 7,
    repo_id: 19,
    github_pull_request_id: 777888,
    pr_number: 73,
    linked_issue_id: 998877,
    linked_issue_number: 42,
    opener_handle: "octocat",
    opener_github_id: 12345,
    status: "awaiting_ci",
    ci_status: "pending",
    scope_check_result: "in_scope",
    review_summary: "The change matches the issue and repository guidance.",
    assignment_status: "assigned_match",
    last_reviewed_head_sha: "abc123",
    last_delivery_id: "delivery-123",
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
}

function createDatabase(firstResults, allResults = [], mergeIntents = [], aiProviders = [aiProviderRow()]) {
  const database = {
    statements: [],
    batches: [],
    prepare(sql) {
      const statement = {
        sql,
        bindings: [],
        bind(...bindings) {
          this.bindings = bindings;
          return this;
        },
        async first() {
          // Merge-intent lookups are answered by SQL shape rather than from the positional
          // queue, so adding one does not shift every fixture in this file.
          if (sql.includes("FROM merge_intents")) {
            return mergeIntents.shift() ?? null;
          }
          return firstResults.shift() ?? null;
        },
        async run() {
          return {
            success: true,
            results: [],
            meta: {
              changes: 1,
              duration: 0,
              last_row_id: 1,
              changed_db: true,
              rows_read: 0,
              rows_written: 1,
              size_after: 0
            }
          };
        },
        async all() {
          // Provider lookups are answered by SQL shape rather than from the positional
          // queue, so the fallback list does not shift every fixture in this file.
          if (sql.includes("FROM ai_providers")) {
            return {
              success: true,
              results: aiProviders,
              meta: {
                changes: 0,
                duration: 0,
                last_row_id: 0,
                changed_db: false,
                rows_read: aiProviders.length,
                rows_written: 0,
                size_after: 0
              }
            };
          }
          return allResults.shift() ?? {
            success: true,
            results: [],
            meta: {
              changes: 0,
              duration: 0,
              last_row_id: 0,
              changed_db: false,
              rows_read: 0,
              rows_written: 0,
              size_after: 0
            }
          };
        }
      };

      database.statements.push(statement);
      return statement;
    },
    async batch(statements) {
      database.batches.push(statements);
      return statements.map(() => ({
        success: true,
        results: [],
        meta: {
          changes: 1,
          duration: 0,
          last_row_id: 1,
          changed_db: true,
          rows_read: 0,
          rows_written: 1,
          size_after: 0
        }
      }));
    }
  };

  return database;
}

function createSynchronizeDatabase(encryptedProviderKey) {
  const database = createDatabase([], []);
  const oldEvent = reviewedPullRequestEvent();
  const newEvent = { ...oldEvent, last_reviewed_head_sha: "def456", last_delivery_id: "sync-delivery-456" };
  let pullRequestEventReads = 0;
  const originalPrepare = database.prepare.bind(database);
  database.prepare = (sql) => {
    const statement = originalPrepare(sql);
    if (sql.includes("FROM github_installations gi")) {
      statement.first = async () => ({ maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 });
    } else if (sql.includes("FROM repos") && sql.includes("github_repository_id")) {
      statement.first = async () => repositoryRow();
    } else if (sql.includes("FROM issues_assignments")) {
      statement.first = async () => ({ assignee_handle: "@OctoCat", assignee_github_id: 12345 });
    } else if (sql.includes("FROM pull_request_controls")) {
      statement.first = async () => null;
    } else if (sql.includes("FROM pr_events")) {
      statement.first = async () => pullRequestEventReads++ === 0 ? oldEvent : newEvent;
        } else if (sql.includes("FROM issue_controls")) {
      statement.first = async () => null;
    }
    return statement;
  };
  return database;
}

function createKv(entries = []) {
  const values = new Map(entries);

  return {
    values,
    async get(key) {
      return values.get(key) ?? null;
    },
    async put(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    }
  };
}

test("approves a workflow run GitHub is holding for a maintainer", async () => {
  const database = createDatabase([
    { maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 },
    repositoryRow()
  ]);
  const githubRequests = [];
  const telegramMessages = [];

  const response = await handleGitHubWebhook(
    createRequest(createWorkflowRunPayload(), { "x-github-event": "workflow_run" }),
    {
      DB: database,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: createKv(),
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);
        githubRequests.push(request);
        if (request.url.endsWith("/access_tokens")) {
          return Response.json(
            { token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" },
            { status: 201 }
          );
        }
        return new Response(null, { status: 201 });
      },
      telegramFetcher: async (input, init) => {
        telegramMessages.push(await new Request(input, init).json());
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
    }
  );

  assert.equal(response.status, 202);
  assert.equal(
    githubRequests.some((request) =>
      request.url.endsWith("/repos/example-org/example-repo/actions/runs/556677/approve")
    ),
    true
  );
  assert.match(telegramMessages[0].text, /Approved a waiting workflow run/);
});

test("explains the missing permission when it cannot approve a held workflow run", async () => {
  const database = createDatabase([
    { maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 },
    repositoryRow()
  ]);
  const telegramMessages = [];

  const response = await handleGitHubWebhook(
    createRequest(createWorkflowRunPayload(), { "x-github-event": "workflow_run" }),
    {
      DB: database,
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_APP_SLUG: "mergekeeper",
      GITHUB_WEBHOOK_SECRET: secret,
      KV: createKv(),
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/access_tokens")) {
          return Response.json(
            { token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" },
            { status: 201 }
          );
        }
        return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
      },
      telegramFetcher: async (input, init) => {
        telegramMessages.push(await new Request(input, init).json());
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
    }
  );

  assert.equal(response.status, 202);
  // The maintainer is told what to grant, and how to unblock this PR meanwhile.
  assert.match(telegramMessages[0].text, /Workflow waiting for approval/);
  assert.match(telegramMessages[0].text, /example-org\/example-repo #73/);
  assert.match(telegramMessages[0].text, /Actions to Read and write/);
  assert.match(telegramMessages[0].text, /settings\/apps\/mergekeeper\/permissions/);
  assert.match(telegramMessages[0].text, /Approve and run/);
});

test("repeats the workflow approval setup notice at most once per installation", async () => {
  const kv = createKv();
  const telegramMessages = [];
  const send = async () =>
    handleGitHubWebhook(
      createRequest(createWorkflowRunPayload(), { "x-github-event": "workflow_run" }),
      {
        DB: createDatabase([
          { maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 },
          repositoryRow()
        ]),
        GITHUB_APP_ID: "4355710",
        GITHUB_APP_PRIVATE_KEY: privateKey,
        GITHUB_WEBHOOK_SECRET: secret,
        KV: kv,
        TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
      },
      {
        githubFetcher: async (input, init) => {
          const request = new Request(input, init);
          if (request.url.endsWith("/access_tokens")) {
            return Response.json(
              { token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" },
              { status: 201 }
            );
          }
          return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
        },
        telegramFetcher: async (input, init) => {
          telegramMessages.push(await new Request(input, init).json());
          return Response.json({ ok: true, result: { message_id: 1 } });
        }
      }
    );

  await send();
  kv.values.delete("github:delivery:workflow-approve:delivery-123");
  await send();

  // Accepting the grant is one installation-level action; repeating it per stalled run
  // would be noise about a single fix.
  assert.equal(telegramMessages.length, 1);
});

test("ignores workflow runs that are not waiting for approval", async () => {
  const githubRequests = [];
  const response = await handleGitHubWebhook(
    createRequest(createWorkflowRunPayload({ status: "completed" }), { "x-github-event": "workflow_run" }),
    {
      DB: createDatabase([
        { maintainer_id: 7, telegram_user_id: 812345678, github_installation_id: 222333444 },
        repositoryRow()
      ]),
      GITHUB_APP_ID: "4355710",
      GITHUB_APP_PRIVATE_KEY: privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      KV: createKv(),
      TELEGRAM_BOT_TOKEN: "1234567890:telegram-test-token"
    },
    {
      githubFetcher: async (input, init) => {
        githubRequests.push(new Request(input, init));
        return Response.json({ total_count: 0, check_runs: [] });
      },
      telegramFetcher: async () => Response.json({ ok: true, result: { message_id: 1 } })
    }
  );

  assert.equal(response.status, 202);
  assert.equal(githubRequests.some((request) => request.url.endsWith("/approve")), false);
});

function createWorkflowRunPayload({ status = "action_required" } = {}) {
  return JSON.stringify({
    action: "requested",
    installation: { id: 222333444 },
    repository: {
      id: 987654,
      name: "example-repo",
      full_name: "example-org/example-repo",
      owner: { login: "example-org" }
    },
    workflow_run: {
      id: 556677,
      status,
      head_sha: "abc123",
      pull_requests: [{ number: 73 }]
    }
  });
}
