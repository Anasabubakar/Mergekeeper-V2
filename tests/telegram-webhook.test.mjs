import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";

import { handleTelegramWebhook } from "../src/telegram/webhook.ts";

const secret = "telegram-webhook-secret-with-enough-entropy";
const rootMaintainer = maintainer(1, 6276900263);
const aiEncryptionKey = Buffer.from("a".repeat(32)).toString("base64url");
const env = {
  AI_CONFIG_ENCRYPTION_KEY: aiEncryptionKey,
  DB: createDatabase({ firstResults: [rootMaintainer] }),
  GITHUB_APP_SLUG: "mergekeeper",
  TELEGRAM_BOT_TOKEN: "1234567890:test-token",
  TELEGRAM_BOT_USERNAME: "MergeKeeperBot",
  TELEGRAM_MAINTAINER_ID: "6276900263",
  TELEGRAM_WEBHOOK_SECRET: secret
};

test("accepts a signed D1-authorized maintainer update", async () => {
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/status")),
    { ...env, DB: createDatabase({ firstResults: [rootMaintainer] }) },
    { telegramFetcher: createTelegramFetcher([]) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "status" });
});

test("pauses automatic processing with /off", async () => {
  const messages = [];
  const database = createDatabase({ firstResults: [rootMaintainer] });
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/off")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "agent_off" });
  assert.match(messages[0].text, /MergeKeeper is off/);
  const update = database.statements.find((statement) => /UPDATE maintainers/.test(statement.sql));
  assert.deepEqual(update.bindings, [0, rootMaintainer.id]);
});

test("resumes automatic processing with /on", async () => {
  const messages = [];
  const pausedMaintainer = maintainer(1, 6276900263, 0);
  const database = createDatabase({ firstResults: [pausedMaintainer] });
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/on")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "agent_on" });
  assert.match(messages[0].text, /MergeKeeper is on/);
  const update = database.statements.find((statement) => /UPDATE maintainers/.test(statement.sql));
  assert.deepEqual(update.bindings, [1, pausedMaintainer.id]);
});

test("reports no change when /off is repeated while already off", async () => {
  const messages = [];
  const pausedMaintainer = maintainer(1, 6276900263, 0);
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/off")),
    { ...env, DB: createDatabase({ firstResults: [pausedMaintainer] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "already_off" });
  assert.match(messages[0].text, /already off/);
});

test("shows the repository guide when /repo is incomplete", async () => {
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/repo")),
    { ...env, DB: createDatabase({ firstResults: [rootMaintainer], allResults: [result({ results: [repositoryRow()] })] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "repository_menu_shown" });
  assert.equal(messages[0].method, "sendMessage");
  assert.deepEqual(messages[0].reply_markup.inline_keyboard, [[{
    text: "example-org",
    callback_data: "mk:o:example-org:0"
  }]]);
});

test("shows a command guide for /start", async () => {
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/start")),
    { ...env, DB: createDatabase({ firstResults: [rootMaintainer] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "start" });
  assert.match(messages[0].text, /MergeKeeper commands/);
  assert.match(messages[0].text, /\/repo - Repository settings/);
  assert.match(messages[0].text, /\/mcp - MCP server settings/);
  assert.match(messages[0].text, /\/groups - Telegram group review settings/);
  assert.match(messages[0].text, /\/mergekeeper_on/);
  assert.match(messages[0].text, /@MergeKeeperBot <PR link>/);
  assert.equal(
    messages[0].reply_markup.inline_keyboard[1][0].callback_data,
    "mk:ai:show"
  );
});

test("handles an authorized repository callback and edits its settings", async () => {
  const repository = repositoryRow();
  const updated = { ...repository, merge_permission: 1 };
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createCallbackUpdate(6276900263, "mk:r:19:merge")),
    { ...env, DB: createDatabase({ firstResults: [rootMaintainer, updated], allResults: [result({ results: [repository] })] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "repository_settings_updated" });
  assert.equal(messages[0].method, "answerCallbackQuery");
  assert.equal(messages[1].method, "editMessageText");
  assert.match(messages[1].text, /Merge: on/);
});

test("starts and cancels a persistent guidance input from repository controls", async () => {
  const repository = repositoryRow();
  const session = {
    maintainer_id: 1,
    repo_id: 19,
    input_kind: "repository_guidance",
    full_name: repository.full_name
  };
  const messages = [];
  const database = createDatabase({
    firstResults: [rootMaintainer, session],
    allResults: [result({ results: [repository] })]
  });
  const response = await handleTelegramWebhook(
    createRequest(createCallbackUpdate(6276900263, "mk:r:19:guidance_set")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "repository_guidance_requested"
  });
  const sessionInsert = database.statements.find((statement) =>
    statement.sql.includes("INSERT INTO telegram_input_sessions")
  );
  assert.deepEqual(sessionInsert.bindings, [1, 19, 1]);
  assert.match(messages[1].text, /Send the guidance/);
  assert.equal(
    messages[1].reply_markup.inline_keyboard[0][0].callback_data,
    "mk:r:19:guidance_cancel"
  );
});

test("saves the next plain text message as repository guidance", async () => {
  const repository = repositoryRow();
  const updated = { ...repository, custom_guidance: "Require regression tests." };
  const database = createDatabase({
    firstResults: [
      rootMaintainer,
      null,
      {
        maintainer_id: 1,
        repo_id: 19,
        input_kind: "repository_guidance",
        full_name: repository.full_name
      },
      repository,
      updated
    ]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "Require regression tests.")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "repository_guidance_saved"
  });
  const update = database.statements.find((statement) =>
    statement.sql.includes("UPDATE repos") && statement.sql.includes("custom_guidance")
  );
  assert.equal(update.bindings[3], "Require regression tests.");
  assert.match(messages[0].text, /Guidance saved/);
});

test("rejects Telegram requests without the configured secret", async () => {
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/status"), {
      "x-telegram-bot-api-secret-token": "wrong-secret"
    }),
    env
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_secret" });
});

test("acknowledges but ignores users without a valid invite", async () => {
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "/start")),
    { ...env, DB: createDatabase({ firstResults: [null] }) }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    accepted: true,
    ignored: "uninvited_user"
  });
});

test("lets an authorized maintainer use commands in a group", async () => {
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/status", { chatId: -1001, chatType: "group" })),
    { ...env, DB: createDatabase({ firstResults: [rootMaintainer], allResults: [result({ results: [] })] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "status" });
});

test("claims a Telegram update once when production waitUntil handling is enabled", async () => {
  const database = createDatabase({
    firstResults: [rootMaintainer],
    runResults: [result({ changes: 1 }), result({ changes: 1 }), result({ changes: 0 })]
  });
  const first = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/status", { updateId: 9911 })),
    { ...env, DB: database },
    { waitUntil: () => undefined, telegramFetcher: createTelegramFetcher([]) }
  );
  assert.equal(first.status, 202);

  const duplicate = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/status", { updateId: 9911 })),
    { ...env, DB: database },
    { waitUntil: () => undefined, telegramFetcher: createTelegramFetcher([]) }
  );
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { accepted: true, ignored: "duplicate_update" });
});

test("acknowledges a private conversation before background processing finishes", async () => {
  const waits = [];
  const messages = [];
  const database = createDatabase({
    firstResults: [rootMaintainer, null],
    runResults: [result({ changes: 1 }), result({ changes: 1 })]
  });
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "hello", { updateId: 9912 })),
    { ...env, DB: database },
    { waitUntil: (promise) => waits.push(promise), telegramFetcher: createTelegramFetcher(messages) }
  );
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "conversation_queued" });
  assert.equal(waits.length, 1);
  await Promise.all(waits);
  assert.match(messages.at(-1).text, /AI provider is not configured/);
});

test("records a maintainer stop request without calling the conversation model", async () => {
  const messages = [];
  const database = createDatabase({ firstResults: [rootMaintainer] });
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "alright thats enough")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages), now: new Date("2026-08-24T20:15:00.000Z") }
  );
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "batch_stop_requested" });
  assert.match(messages[0].text, /Stopping the active batch/);
  assert.equal(database.statements.some((statement) => statement.sql.includes("telegram_batch_controls")), true);
});

test("understands a typoed repository-qualified stop request", async () => {
  const messages = [];
  const database = createDatabase({ firstResults: [rootMaintainer] });
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "stop reviiwing the pr in trustrove contract")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "batch_stop_requested" });
});

test("supports the explicit /stop command", async () => {
  const messages = [];
  const database = createDatabase({ firstResults: [rootMaintainer] });
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/stop@MergeKeeperBot")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "batch_stop_requested" });
});

test("lets the root maintainer create a single-use invite link", async () => {
  const database = createDatabase({ firstResults: [rootMaintainer] });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/invite")),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "invite_created" });
  assert.match(
    messages[0].text,
    /^Invite link \(valid for 24 hours\):\nhttps:\/\/t\.me\/MergeKeeperBot\?start=invite_[A-Za-z0-9_-]{43}$/
  );
  assert.match(database.statements[1].bindings[0], /^[a-f0-9]{64}$/);
  assert.equal(messages[0].text.includes(database.statements[1].bindings[0]), false);
});

test("denies invite creation to non-root maintainers", async () => {
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "/invite")),
    { ...env, DB: createDatabase({ firstResults: [maintainer(7, 812345678)] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "invite_denied" });
  assert.equal(messages[0].text, "Only the root maintainer can create invites.");
});

test("claims a valid invite and authorizes the Telegram user", async () => {
  const inviteToken = "A".repeat(43);
  const database = createDatabase({
    firstResults: [null],
    batchResults: [
      [
        result({ changes: 1 }),
        result({ changes: 1 }),
        result({
          results: [
            {
              maintainer_id: 7,
              telegram_user_id: 812345678,
              allowlisted_email: null,
              base_url: null,
              model: null,
              api_key_ciphertext: null,
              api_key_nonce: null,
              api_key_version: null,
              agent_enabled: 1,
              maintainer_created_at: "2026-08-16 12:00:00",
              maintainer_updated_at: "2026-08-16 12:00:00",
              token_hash: "b".repeat(64),
              created_by_maintainer_id: 1,
              claimed_by_maintainer_id: 7,
              expires_at: "2026-08-17T12:00:00.000Z",
              claimed_at: "2026-08-16T12:00:00.000Z",
              invite_created_at: "2026-08-16 11:59:00"
            }
          ]
        })
      ]
    ]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, `/start invite_${inviteToken}`)),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "invite_claimed" });
  assert.equal(
    messages[0].text,
    "Connected to MergeKeeperBot. Use /connect to link a GitHub installation. Use /ai to configure an AI provider."
  );
});

test("creates a state-bound GitHub App installation link", async () => {
  const database = createDatabase({ firstResults: [maintainer(7, 812345678)] });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "/connect")),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "connect_created" });
  assert.match(
    messages[0].text,
    /^Connect GitHub installation \(valid for 10 minutes\):\nhttps:\/\/github\.com\/apps\/mergekeeper\/installations\/new\?state=[A-Za-z0-9_-]{43}$/
  );
  assert.match(database.statements[1].bindings[0], /^[a-f0-9]{64}$/);
});

test("shows repository settings with the standard default", async () => {
  const database = createDatabase({
    firstResults: [maintainer(7, 812345678), repositoryRow()]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "/repo example-org/example-repo show")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "repository_settings_shown"
  });
  assert.equal(
    messages[0].text,
    [
      "Repository settings — example-org/example-repo",
      "Merge: off",
      "Method: squash",
      "Strictness: standard",
      "Guidance: none"
    ].join("\n")
  );
});

test("updates one repository setting without overwriting the others", async () => {
  const repository = repositoryRow({
    reviewStrictness: "strict",
    customGuidance: "Require regression tests."
  });
  const updated = { ...repository, merge_permission: 1 };
  const database = createDatabase({
    firstResults: [maintainer(7, 812345678), repository, updated]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "/repo example-org/example-repo merge on")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "repository_settings_updated"
  });
  const update = database.statements.find((statement) =>
    statement.sql.includes("UPDATE repos") && statement.sql.includes("merge_permission")
  );
  assert.deepEqual(update.bindings, [
    1,
    "squash",
    "strict",
    "Require regression tests.",
    null,
    7,
    repository.github_repository_id
  ]);
  assert.equal(
    messages[0].text,
    "Repository updated — example-org/example-repo\nMerge: on"
  );
});

test("updates repository method, strictness, and guidance through the same config path", async () => {
  const cases = [
    {
      command: "/repo example-org/example-repo method merge",
      expectedBinding: "merge",
      bindingIndex: 1,
      message: "Method: merge"
    },
    {
      command: "/repo example-org/example-repo strictness strict",
      expectedBinding: "strict",
      bindingIndex: 2,
      message: "Strictness: strict"
    },
    {
      command: "/repo example-org/example-repo guidance Require regression tests.",
      expectedBinding: "Require regression tests.",
      bindingIndex: 3,
      message: "Guidance: Require regression tests."
    },
    {
      command: "/repo example-org/example-repo guidance clear",
      expectedBinding: null,
      bindingIndex: 3,
      message: "Guidance: none"
    }
  ];

  for (const item of cases) {
    const repository = repositoryRow();
    const database = createDatabase({
      firstResults: [maintainer(7, 812345678), repository, repository]
    });
    const messages = [];
    const response = await handleTelegramWebhook(
      createRequest(createUpdate(812345678, item.command)),
      { ...env, DB: database },
      { telegramFetcher: createTelegramFetcher(messages) }
    );

    assert.equal(response.status, 202);
    const update = database.statements.find((statement) =>
      statement.sql.includes("UPDATE repos") && statement.sql.includes("merge_permission")
    );
    assert.equal(update.bindings[item.bindingIndex], item.expectedBinding);
    assert.equal(
      messages[0].text,
      `Repository updated — example-org/example-repo\n${item.message}`
    );
  }
});

test("reports a repository settings command for an unconnected repository", async () => {
  const database = createDatabase({
    firstResults: [maintainer(7, 812345678), null]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "/repo missing/repo show")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "repository_not_connected"
  });
  assert.equal(messages[0].text, "Repository not connected — missing/repo");
});

test("stores a repository-qualified assignment instruction", async () => {
  const repository = repositoryRow();
  const assignment = assignmentRow();
  const database = createDatabase({
    firstResults: [maintainer(7, 812345678), repository, assignment]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(
      createUpdate(
        812345678,
        "example-org/example-repo issue #42 is assigned to @someone"
      )
    ),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "assignment_saved" });
  const assignmentInsert = database.statements.find((statement) =>
    statement.sql.includes("INSERT INTO issues_assignments")
  );
  assert.deepEqual(assignmentInsert.bindings, [7, 19, null, 42, "someone", null]);
  assert.equal(
    messages[0].text,
    "Assignment saved — example-org/example-repo #42\nAssignee: @someone"
  );
});

test("stores an issue scope note and exposes it through the review control state", async () => {
  const repository = repositoryRow();
  const control = {
    maintainer_id: 7,
    repo_id: 19,
    issue_number: 42,
    scope_note: "Only change the payroll adapter.",
    priority: 0,
    created_at: "2026-08-18 12:00:00",
    updated_at: "2026-08-18 12:00:00"
  };
  const messages = [];
  const database = createDatabase({ firstResults: [rootMaintainer, repository, control] });
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "example-org/example-repo issue #42 scope: Only change the payroll adapter.")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.deepEqual(await response.json(), { accepted: true, handled: "issue_scope_saved" });
  assert.match(messages[0].text, /Scope note saved/);
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO issue_controls")), true);
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO agent_memory")), true);
});

test("holds a PR and provides a clickable release control", async () => {
  const repository = repositoryRow();
  const control = {
    maintainer_id: 7,
    repo_id: 19,
    pr_number: 73,
    hold: 1,
    created_at: "2026-08-18 12:00:00",
    updated_at: "2026-08-18 12:00:00"
  };
  const messages = [];
  const database = createDatabase({ firstResults: [rootMaintainer, repository, control] });
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "example-org/example-repo hold PR #73")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.deepEqual(await response.json(), { accepted: true, handled: "pull_request_held" });
  assert.equal(messages[0].reply_markup.inline_keyboard[0][0].callback_data, "mk:control:release:19:73");
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO agent_memory")), true);
});

test("releases a PR hold from the clickable Telegram control", async () => {
  const repository = repositoryRow();
  const control = { ...repository, hold: 0 };
  const messages = [];
  const database = createDatabase({ firstResults: [rootMaintainer, repository, control] });
  const response = await handleTelegramWebhook(
    createRequest(createCallbackUpdate(6276900263, "mk:control:release:19:73")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.deepEqual(await response.json(), { accepted: true, handled: "pull_request_hold_released" });
  assert.equal(messages[0].method, "answerCallbackQuery");
  assert.match(messages[1].text, /PR hold released/);
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO agent_memory")), true);
});

test("shows current PR status, linked issue, priority, and hold state", async () => {
  const repository = repositoryRow();
  const event = {
    id: 15,
    maintainer_id: 7,
    repo_id: 19,
    github_pull_request_id: 777888,
    pr_number: 73,
    linked_issue_id: 456789,
    linked_issue_number: 42,
    opener_handle: "contributor",
    opener_github_id: 8765,
    status: "awaiting_ci",
    ci_status: "passing",
    scope_check_result: "in_scope",
    review_summary: "Clean review.",
    assignment_status: "assigned_match",
    last_reviewed_head_sha: "abc123",
    last_delivery_id: "delivery-1",
    created_at: "2026-08-18 12:00:00",
    updated_at: "2026-08-18 12:00:00"
  };
  const prControl = { maintainer_id: 7, repo_id: 19, pr_number: 73, hold: 1 };
  const issueControl = { maintainer_id: 7, repo_id: 19, issue_number: 42, priority: 1, scope_note: "scope", created_at: "", updated_at: "" };
  const messages = [];
  const database = createDatabase({ firstResults: [rootMaintainer, repository, event, prControl, issueControl] });
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "example-org/example-repo status PR #73")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.deepEqual(await response.json(), { accepted: true, handled: "pull_request_status_shown" });
  assert.match(messages[0].text, /State: awaiting_ci/);
  assert.match(messages[0].text, /Priority: high/);
  assert.match(messages[0].text, /Hold: on/);
});

test("uses the only active repository when an assignment omits owner/repo", async () => {
  const repository = repositoryRow();
  const database = createDatabase({
    firstResults: [maintainer(7, 812345678), assignmentRow()],
    allResults: [result({ results: [repository] })]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "issue #42 is assigned to @someone")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "assignment_saved" });
  assert.deepEqual(database.statements[1].bindings, [7]);
  assert.equal(
    messages[0].text,
    "Assignment saved — example-org/example-repo #42\nAssignee: @someone"
  );
});

test("asks for owner/repo when multiple active repositories exist", async () => {
  const database = createDatabase({
    firstResults: [maintainer(7, 812345678)],
    allResults: [
      result({
        results: [
          repositoryRow(),
          repositoryRow({ id: 20, fullName: "example-org/second-repo" })
        ]
      })
    ]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "issue #42 is assigned to @someone")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "assignment_repository_required"
  });
  assert.equal(
    messages[0].text,
    [
      "Which repository? Reply with owner/repo, for example:",
      "AfriWage/AfriWage issue #42 is assigned to @someone"
    ].join("\n")
  );
  assert.equal(
    database.statements.some((statement) =>
      statement.sql.includes("INSERT INTO issues_assignments")
    ),
    false
  );
});

test("reports a qualified repository that is not connected", async () => {
  const database = createDatabase({
    firstResults: [maintainer(7, 812345678), null]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(
      createUpdate(812345678, "missing/repo issue #42 is assigned to @someone")
    ),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "assignment_repository_not_connected"
  });
  assert.equal(messages[0].text, "Repository not connected — missing/repo");
});

test("reports when an unqualified assignment has no active repository", async () => {
  const database = createDatabase({
    firstResults: [maintainer(7, 812345678)],
    allResults: [result()]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(812345678, "issue #42 is assigned to @someone")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "assignment_repository_not_connected"
  });
  assert.equal(messages[0].text, "Repository not connected — no active repositories");
});

test("shows provider templates when AI provider configuration is missing", async () => {
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/ai")),
    { ...env, DB: createDatabase({ firstResults: [rootMaintainer, null] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "ai_status" });
  assert.match(messages[0].text, /AI provider - not configured/);
  assert.deepEqual(messages[0].reply_markup.inline_keyboard, [
    [{ text: "Groq", callback_data: "mk:ai:template:groq" }],
    [{ text: "Google Gemini", callback_data: "mk:ai:template:google-gemini" }],
    [{ text: "HCNSEC DeepSeek", callback_data: "mk:ai:template:hcnsec-deepseek" }],
    [{ text: "Anthropic Claude", callback_data: "mk:ai:template:anthropic" }],
    [{ text: "Custom provider", callback_data: "mk:ai:custom" }]
  ]);
});

test("opens AI provider settings from the help menu button", async () => {
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createCallbackUpdate(6276900263, "mk:ai:show")),
    { ...env, DB: createDatabase({ firstResults: [rootMaintainer, null] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.deepEqual(await response.json(), { accepted: true, handled: "ai_status" });
  assert.equal(messages[0].method, "answerCallbackQuery");
  assert.equal(messages[1].method, "editMessageText");
  assert.match(messages[1].text, /AI provider - not configured/);
});

test("starts a provider template setup from the clickable AI menu", async () => {
  const database = createDatabase({ firstResults: [rootMaintainer] });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createCallbackUpdate(6276900263, "mk:ai:template:hcnsec-deepseek")),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.deepEqual(await response.json(), { accepted: true, handled: "ai_setup_started" });
  assert.equal(messages[0].method, "answerCallbackQuery");
  assert.equal(messages[1].method, "editMessageText");
  assert.match(messages[1].text, /choose model/);
  assert.equal(
    messages[1].reply_markup.inline_keyboard[0][0].callback_data,
    "mk:ai:cancel"
  );
});

test("guides a custom AI provider through URL, model, and API key stages", async () => {
  const startDatabase = createDatabase({ firstResults: [rootMaintainer] });
  const startMessages = [];
  const startResponse = await handleTelegramWebhook(
    createRequest(createCallbackUpdate(6276900263, "mk:ai:custom")),
    { ...env, DB: startDatabase },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(startMessages)
    }
  );

  assert.deepEqual(await startResponse.json(), {
    accepted: true,
    handled: "ai_custom_setup_started"
  });
  assert.match(startMessages[1].text, /Send the HTTPS base URL/);

  const baseUrlDatabase = createDatabase({
    firstResults: [
      rootMaintainer,
      {
        stage: "base_url",
        base_url: null,
        model: null,
        expires_at: "2026-08-16T12:10:00.000Z"
      }
    ]
  });
  const baseUrlMessages = [];
  const baseUrlResponse = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "https://api.example.com/v1/")),
    { ...env, DB: baseUrlDatabase },
    {
      now: new Date("2026-08-16T12:01:00.000Z"),
      telegramFetcher: createTelegramFetcher(baseUrlMessages)
    }
  );

  assert.deepEqual(await baseUrlResponse.json(), {
    accepted: true,
    handled: "ai_base_url_saved"
  });
  assert.match(baseUrlMessages[0].text, /Send the model name/);
  const baseUrlUpdate = baseUrlDatabase.statements.find((statement) =>
    statement.sql.includes("SET stage = 'model'")
  );
  assert.deepEqual(baseUrlUpdate.bindings, [
    "https://api.example.com/v1",
    1,
    "2026-08-16T12:01:00.000Z"
  ]);

  const modelDatabase = createDatabase({
    firstResults: [
      rootMaintainer,
      {
        stage: "model",
        base_url: "https://api.example.com/v1",
        model: null,
        expires_at: "2026-08-16T12:10:00.000Z"
      }
    ]
  });
  const modelMessages = [];
  const modelResponse = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "example-model")),
    { ...env, DB: modelDatabase },
    {
      now: new Date("2026-08-16T12:02:00.000Z"),
      telegramFetcher: createTelegramFetcher(modelMessages)
    }
  );

  assert.deepEqual(await modelResponse.json(), {
    accepted: true,
    handled: "ai_model_saved"
  });
  assert.match(modelMessages[0].text, /awaiting API key/);
  const modelUpdate = modelDatabase.statements.find((statement) =>
    statement.sql.includes("SET stage = 'api_key'")
  );
  assert.deepEqual(modelUpdate.bindings, [
    "example-model",
    1,
    "2026-08-16T12:02:00.000Z"
  ]);
});

test("rejects a non-HTTPS custom provider URL without advancing setup", async () => {
  const database = createDatabase({
    firstResults: [
      rootMaintainer,
      {
        stage: "base_url",
        base_url: null,
        model: null,
        expires_at: "2026-08-16T12:10:00.000Z"
      }
    ]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "http://api.example.com/v1")),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:01:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "ai_custom_setup_started"
  });
  assert.match(messages[0].text, /Base URL rejected/);
  assert.equal(
    database.statements.some((statement) => statement.sql.includes("SET stage = 'model'")),
    false
  );
});

test("rejects a custom provider model with spaces without advancing setup", async () => {
  const database = createDatabase({
    firstResults: [
      rootMaintainer,
      {
        stage: "model",
        base_url: "https://api.example.com/v1",
        model: null,
        expires_at: "2026-08-16T12:10:00.000Z"
      }
    ]
  });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "model with spaces")),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:02:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "ai_base_url_saved"
  });
  assert.match(messages[0].text, /Model rejected/);
  assert.equal(
    database.statements.some((statement) => statement.sql.includes("SET stage = 'api_key'")),
    false
  );
});

test("cancels clickable AI setup and returns to the provider menu", async () => {
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createCallbackUpdate(6276900263, "mk:ai:cancel")),
    { ...env, DB: createDatabase({ firstResults: [rootMaintainer, null] }) },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "ai_setup_cancelled"
  });
  assert.match(messages[1].text, /AI provider - not configured/);
});

test("clears AI credentials from the clickable provider menu", async () => {
  const configuredMaintainer = {
    ...rootMaintainer,
    api_key_ciphertext: "ciphertext"
  };
  const messages = [];
  const database = createDatabase({ firstResults: [configuredMaintainer] });
  const response = await handleTelegramWebhook(
    createRequest(createCallbackUpdate(6276900263, "mk:ai:clear")),
    { ...env, DB: database },
    { telegramFetcher: createTelegramFetcher(messages) }
  );

  assert.deepEqual(await response.json(), {
    accepted: true,
    handled: "ai_config_cleared"
  });
  assert.match(messages[1].text, /AI provider - not configured/);
  // Clearing disconnects AI review entirely, fallback providers included.
  assert.equal(
    database.statements.some((statement) => statement.sql.includes("DELETE FROM ai_providers")),
    true
  );
});

test("starts the HCNSEC template setup session", async () => {
  const database = createDatabase({ firstResults: [rootMaintainer] });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/ai template:hcnsec-deepseek")),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "ai_setup_started" });
  const setupInsert = database.statements.find((statement) =>
    statement.sql.includes("INSERT INTO ai_provider_setup_sessions")
  );
  assert.deepEqual(setupInsert.bindings, [
    1,
    "https://api.hcnsec.cn/v1",
    "openai_chat",
    "hcnsec-deepseek",
    "replace_primary",
    "2026-08-16T12:10:00.000Z"
  ]);
  assert.match(messages[0].text, /Example model: DeepSeek-V4-Pro/);
  assert.match(messages[0].text, /Send the model name/);
});

test("lets a Groq maintainer choose the model before entering the API key", async () => {
  const database = createDatabase({ firstResults: [rootMaintainer] });
  const messages = [];
  const response = await handleTelegramWebhook(
    createRequest(createCallbackUpdate(6276900263, "mk:ai:template:groq")),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:00:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.deepEqual(await response.json(), { accepted: true, handled: "ai_setup_started" });
  const setupInsert = database.statements.find((statement) =>
    statement.sql.includes("INSERT INTO ai_provider_setup_sessions")
  );
  assert.deepEqual(setupInsert.bindings, [
    1,
    "https://api.groq.com/openai/v1",
    "openai_chat",
    "groq",
    "replace_primary",
    "2026-08-16T12:10:00.000Z"
  ]);
  assert.match(messages[1].text, /Example model: llama-3.3-70b-versatile/);
  assert.match(messages[1].text, /Send the model name/);
});

test("encrypts a pending AI key and deletes its Telegram message", async () => {
  const database = createDatabase({
    firstResults: [
      rootMaintainer,
      {
        stage: "api_key",
        base_url: "https://api.hcnsec.cn/v1",
        model: "DeepSeek-V4-Pro",
        expires_at: "2026-08-16T12:10:00.000Z"
      }
    ]
  });
  const messages = [];
  const apiKey = "sk-test-telegram-provider-key";
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, apiKey, { messageId: 123 })),
    { ...env, DB: database },
    {
      now: new Date("2026-08-16T12:01:00.000Z"),
      telegramFetcher: createTelegramFetcher(messages)
    }
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true, handled: "ai_configured" });
  assert.equal(database.statements[2].bindings.includes(apiKey), false);
  assert.equal(messages[0].method, "deleteMessage");
  assert.deepEqual(
    { chat_id: messages[0].chat_id, message_id: messages[0].message_id },
    { chat_id: 6276900263, message_id: 123 }
  );
  assert.equal(messages[1].method, "sendMessage");
  assert.match(messages[1].text, /Model: DeepSeek-V4-Pro/);
});

test("rejects malformed JSON after authenticating the request", async () => {
  const response = await handleTelegramWebhook(createRequest("not-json"), env);

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_json" });
});

test("requires POST requests", async () => {
  const response = await handleTelegramWebhook(
    new Request("https://example.com/webhooks/telegram", {
      method: "GET",
      headers: { "x-telegram-bot-api-secret-token": secret }
    }),
    env
  );

  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
});

test("rejects oversized Telegram updates", async () => {
  const response = await handleTelegramWebhook(
    createRequest(createUpdate(6276900263, "/status"), {
      "content-length": String(1024 * 1024 + 1)
    }),
    env
  );

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "payload_too_large" });
});

function createUpdate(
  senderId,
  text,
  { chatId = senderId, chatType = "private", messageId = 42, updateId = 9001 } = {}
) {
  return JSON.stringify({
    update_id: updateId,
    message: {
      message_id: messageId,
      chat: { id: chatId, type: chatType },
      from: { id: senderId, is_bot: false, first_name: "Maintainer" },
      text
    }
  });
}

function createCallbackUpdate(senderId, data, { chatId = senderId, messageId = 42 } = {}) {
  return JSON.stringify({
    update_id: 9002,
    callback_query: {
      id: "callback-9002",
      from: { id: senderId, is_bot: false, first_name: "Maintainer" },
      data,
      message: {
        message_id: messageId,
        chat: { id: chatId, type: "private" },
        text: "Repository settings"
      }
    }
  });
}

function createRequest(body, overrides = {}) {
  return new Request("https://example.com/webhooks/telegram", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": secret,
      ...overrides
    },
    body
  });
}

function createTelegramFetcher(messages) {
  return async (input, init) => {
    const method = new URL(input).pathname.split("/").at(-1);
    messages.push({ method, ...JSON.parse(init.body) });
    return Response.json({
      ok: true,
      result: method === "deleteMessage" || method === "answerCallbackQuery"
        ? true
        : { message_id: messages.length }
    });
  };
}

function createDatabase({ firstResults = [], allResults = [], batchResults = [], runResults = [] } = {}) {
  const database = {
    statements: [],
    prepare(sql) {
      const statement = {
        sql,
        bindings: [],
        bind(...bindings) {
          this.bindings = bindings;
          return this;
        },
        async first() {
          return firstResults.shift() ?? null;
        },
        async run() {
          return runResults.shift() ?? result({ changes: 1, lastRowId: 1 });
        },
        async all() {
          return allResults.shift() ?? result();
        }
      };
      database.statements.push(statement);
      return statement;
    },
    async batch(statements) {
      return batchResults.shift() ?? [];
    }
  };
  return database;
}

function repositoryRow({
  id = 19,
  fullName = "example-org/example-repo",
  reviewStrictness = null,
  customGuidance = null
} = {}) {
  const [owner, name] = fullName.split("/");
  return {
    id,
    maintainer_id: 7,
    github_repository_id: 987654 + id,
    github_installation_id: 222333444,
    owner,
    name,
    full_name: fullName,
    merge_permission: 0,
    merge_method: "squash",
    review_strictness: reviewStrictness,
    custom_guidance: customGuidance,
    connected_mcp_json: "[]",
    active: 1,
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
}

function assignmentRow() {
  return {
    id: 31,
    maintainer_id: 7,
    repo_id: 19,
    github_issue_id: null,
    issue_number: 42,
    assignee_handle: "someone",
    assignee_github_id: null,
    source: "telegram",
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
}

function maintainer(id, telegramUserId, agentEnabled = 1) {
  return {
    id,
    telegram_user_id: telegramUserId,
    allowlisted_email: null,
    base_url: null,
    model: null,
    api_key_ciphertext: null,
    api_key_nonce: null,
    api_key_version: null,
    agent_enabled: agentEnabled,
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
}

function result({ changes = 0, results = [], lastRowId = 0 } = {}) {
  return {
    success: true,
    results,
    meta: {
      changes,
      duration: 0,
      last_row_id: lastRowId,
      changed_db: changes > 0,
      rows_read: results.length,
      rows_written: changes,
      size_after: 0
    }
  };
}
