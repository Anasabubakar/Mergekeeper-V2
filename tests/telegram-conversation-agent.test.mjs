import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { handleConversationalTelegramMessage, hasExplicitReviewOverride, parseDeterministicAllOpenCommand, parseDeterministicBatchCommand, parseDeterministicReviewMergeCommand, parseDeterministicReviewRangeCommand, shouldOverrideDependencyBotMissingIssue } from "../src/telegram/conversation-agent.ts";
import { encryptProviderApiKey } from "../src/ai/provider-credentials.ts";

const provider = {
  apiKey: "sk-conversation-test",
  baseUrl: "https://api.example.test/v1",
  model: "gpt-5.6-sol"
};
const encryptionKey = Buffer.from("a".repeat(32)).toString("base64url");
const encryptedProviderKey = await encryptProviderApiKey(provider.apiKey, {
  maintainerId: 1,
  encryptionKey
});
const { privateKey: githubPrivateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs1" },
  publicKeyEncoding: { format: "pem", type: "spki" }
});

test("answers a natural-language maintainer request and applies a validated hold action", async () => {
  const messages = [];
  const database = createDatabase({
    firstResults: [
      providerRow(),
      null,
      { id: 7, maintainer_id: 1, role: "user", content: "Please hold PR 73.", created_at: "2026-08-18" },
      { id: 8, maintainer_id: 1, role: "assistant", content: "Already done.", created_at: "2026-08-18" },
      { hold: 1 }
    ],
    allResults: [
      result({ results: [repositoryRow()] }),
      result({ results: [
        { id: 7, maintainer_id: 1, role: "user", content: "Please hold PR 73.", created_at: "2026-08-18" },
        { id: 8, maintainer_id: 1, role: "assistant", content: "Already done.", created_at: "2026-08-18" }
      ] }),
      result({ results: [] }),
      result({ results: [] }),
      result({ results: [repositoryRow()] }),
      result({ results: [] })
    ]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "Please hold PR 73 for now.",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      messages.push({ url: request.url, body: await request.json() });
      if (request.url.includes("api.telegram.org")) {
        return telegramResponse(request);
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          reply: "I’ll hold it while you review the scope.",
          actions: [{ kind: "hold", repository: "example-org/example-repo", pullRequestNumber: 73 }]
        }) } }]
      });
    }
  });

  assert.equal(handled, "conversation_replied");
  assert.equal(messages[0].url.endsWith("/sendChatAction"), true);
  assert.deepEqual(messages[0].body, { chat_id: 6276900263, action: "typing" });
  assert.equal(messages[1].body.model, provider.model);
  assert.equal(messages.at(-1).body.chat_id, 6276900263);
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO pull_request_controls")), true);
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO telegram_conversations")), true);
});

test("does not call an LLM when the maintainer has no provider", async () => {
  let calls = 0;
  const database = createDatabase({ firstResults: [null] });
  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "What is happening with the repository?",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async () => {
      calls += 1;
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
  });

  assert.equal(handled, "conversation_provider_missing");
  assert.equal(calls, 1);
});

test("returns an ordinary natural-language reply without requiring action JSON", async () => {
  const messages = [];
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [result({ results: [repositoryRow()] }), result({ results: [] }), result({ results: [] }), result({ results: [] })]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "hello",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      messages.push({ url: request.url, body: await request.json() });
      if (request.url.includes("api.telegram.org")) {
        return telegramResponse(request);
      }
      return Response.json({
        choices: [{ message: { content: "Hey. I’m ready to help with your repositories and pull requests." } }]
      });
    }
  });

  assert.equal(handled, "conversation_replied");
  assert.match(messages.at(-1).body.text, /I.m ready to help/);
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO telegram_conversations")), true);
});

test("unwraps a malformed reply-only JSON envelope instead of exposing it in Telegram", async () => {
  const messages = [];
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [result({ results: [repositoryRow()] }), result({ results: [] }), result({ results: [] }), result({ results: [] })]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "https://github.com/example-org/example-repo/pull/73",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      messages.push({ url: request.url, body: await request.json() });
      if (request.url.includes("api.telegram.org")) return telegramResponse(request);
      return Response.json({
        choices: [{ message: { content: '{"reply":"I see PR #73 ("Fix validation"). Would you like me to review it?","actions":[]}' } }]
      });
    }
  });

  assert.equal(handled, "conversation_replied");
  assert.equal(messages.at(-1).body.text, 'I see PR #73 ("Fix validation"). Would you like me to review it?');
});

test("applies a validated action returned in a JSON code fence", async () => {
  const messages = [];
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [
      result({ results: [repositoryRow()] }),
      result({ results: [] }),
      result({ results: [] }),
      result({ results: [] }),
      result({ results: [repositoryRow()] })
    ]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "Hold example-org/example-repo PR 73.",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      messages.push({ url: request.url, body: await request.json() });
      if (request.url.includes("api.telegram.org")) return telegramResponse(request);
      return Response.json({
        choices: [{ message: { content: `\`\`\`json
{
  "reply": "I applied the hold.",
  "actions": [{
    "kind": "hold",
    "repository": "example-org/example-repo",
    "pullRequestNumber": 73
  }]
}
\`\`\`` } }]
      });
    }
  });

  assert.equal(handled, "conversation_replied");
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO pull_request_controls")), true);
  assert.match(messages.at(-1).body.text, /Held example-org\/example-repo PR #73/);
});

test("accepts text content arrays from OpenAI-compatible providers", async () => {
  const messages = [];
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [result({ results: [repositoryRow()] }), result({ results: [] }), result({ results: [] }), result({ results: [] })]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "what can you do?",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      messages.push({ url: request.url, body: await request.json() });
      if (request.url.includes("api.telegram.org")) {
        return telegramResponse(request);
      }
      return Response.json({
        choices: [{ message: { content: [{ type: "text", text: "I can review, explain, hold, and merge when safe." }] } }]
      });
    }
  });

  assert.equal(handled, "conversation_replied");
  assert.match(messages.at(-1).body.text, /review, explain, hold/);
});

test("uses an explicitly configured Anthropic messages endpoint", async () => {
  const messages = [];
  const anthropicProvider = {
    apiKey: "sk-anthropic-test",
    baseUrl: "https://api.example.test",
    model: "gpt-5.6-sol"
  };
  const anthropicKey = await encryptProviderApiKey(anthropicProvider.apiKey, {
    maintainerId: 1,
    encryptionKey
  });
  const database = createDatabase({
    firstResults: [{
      base_url: anthropicProvider.baseUrl,
      model: anthropicProvider.model,
      response_format: "anthropic_messages",
      provider_template: null,
      api_key_ciphertext: anthropicKey.ciphertext,
      api_key_nonce: anthropicKey.nonce,
      api_key_version: anthropicKey.version
    }, null],
    allResults: [result({ results: [repositoryRow()] }), result({ results: [] }), result({ results: [] }), result({ results: [] })]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "hello",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      messages.push({ url: request.url, body: await request.json() });
      if (request.url.includes("api.telegram.org")) {
        return telegramResponse(request);
      }
      return Response.json({ content: [{ type: "text", text: "Hello from the provider." }] });
    }
  });

  assert.equal(handled, "conversation_replied");
  const providerMessage = messages.find((message) => message.url === "https://api.example.test/messages");
  assert.equal(providerMessage.body.model, anthropicProvider.model);
  assert.equal(providerMessage.body.messages[0].role, "user");
  assert.match(messages.at(-1).body.text, /Hello from the provider/);
});

test("does not guess a versioned endpoint for a custom provider", async () => {
  const messages = [];
  const customProvider = {
    apiKey: "sk-custom-test",
    baseUrl: "https://api.example.test",
    model: "custom-model"
  };
  const customKey = await encryptProviderApiKey(customProvider.apiKey, {
    maintainerId: 1,
    encryptionKey
  });
  const database = createDatabase({
    firstResults: [{
      base_url: customProvider.baseUrl,
      model: customProvider.model,
      api_key_ciphertext: customKey.ciphertext,
      api_key_nonce: customKey.nonce,
      api_key_version: customKey.version
    }, null],
    allResults: [result({ results: [repositoryRow()] }), result({ results: [] }), result({ results: [] }), result({ results: [] })]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "hello",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      messages.push(request.url);
      if (request.url.includes("api.telegram.org")) return telegramResponse(request);
      if (request.url === "https://api.example.test/chat/completions") return new Response("not found", { status: 404 });
      return Response.json({ choices: [{ message: { content: "Hello from the versioned endpoint." } }] });
    }
  });

  assert.equal(handled, "conversation_failed");
  assert.deepEqual(messages.filter((url) => !url.includes("api.telegram.org")), ["https://api.example.test/chat/completions"]);
});

test("applies natural-language repository configuration actions", async () => {
  const messages = [];
  const database = createDatabase({
    firstResults: [providerRow(), repositoryRow()],
    allResults: [
      result({ results: [repositoryRow()] }),
      result({ results: [] }),
      result({ results: [] }),
      result({ results: [] }),
      result({ results: [repositoryRow()] })
    ]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "Turn off auto-merge for example-org/example-repo and require strict reviews.",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      messages.push({ url: request.url, body: await request.json() });
      if (request.url.includes("api.telegram.org")) {
        return telegramResponse(request);
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          reply: "I’ll update those repository safeguards.",
          actions: [{
            kind: "configure_repository",
            repository: "example-org/example-repo",
            mergePermission: false,
            reviewStrictness: "strict"
          }]
        }) } }]
      });
    }
  });

  assert.equal(handled, "conversation_replied");
  assert.match(messages.at(-1).body.text, /Updated example-org\/example-repo: merge off, strictness strict/);
  const update = database.statements.find((statement) => statement.sql.includes("SET merge_permission"));
  assert.deepEqual(update.bindings.slice(0, 3), [0, "squash", "strict"]);
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO agent_memory")), true);
});

test("fails closed on an invalid model action", async () => {
  const database = createDatabase({
    firstResults: [providerRow()],
    allResults: [result({ results: [repositoryRow()] }), result({ results: [] })]
  });

  const handled = await handleConversationalTelegramMessage({
      database,
      maintainerId: 1,
      encryptionKey,
      text: "Do something unsafe.",
      chatId: 6276900263,
      token: "123:test",
      fetcher: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.includes("api.telegram.org")) return telegramResponse(request);
        return Response.json({ choices: [{ message: { content: JSON.stringify({ reply: "Done", actions: [{ kind: "delete_repository", repository: "example-org/example-repo" }] }) } }] });
      }
    });
  assert.equal(handled, "conversation_failed");
  assert.equal(database.statements.some((statement) => statement.sql.includes("pull_request_controls")), false);
});

test("explains provider authentication failures without exposing credentials", async () => {
  const messages = [];
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [result({ results: [repositoryRow()] }), result({ results: [] }), result({ results: [] }), result({ results: [] })]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "hello",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("api.telegram.org")) {
        messages.push(await request.json());
        return telegramResponse(request);
      }
      return new Response(JSON.stringify({ error: { message: "invalid api key" } }), { status: 401, headers: { "content-type": "application/json" } });
    }
  });

  assert.equal(handled, "conversation_failed");
  assert.match(messages.at(-1).text, /rejected its API key \(401\)/);
  assert.match(messages.at(-1).text, /\/ai/);
  assert.equal(messages.at(-1).text.includes(provider.apiKey), false);
});

test("times out a stalled provider and still sends a Telegram reply", async () => {
  const messages = [];
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [result({ results: [repositoryRow()] }), result({ results: [] }), result({ results: [] }), result({ results: [] })]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "hello",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("api.telegram.org")) {
        messages.push(await request.json());
        return telegramResponse(request);
      }
      throw new DOMException("timed out", "TimeoutError");
    }
  });

  assert.equal(handled, "conversation_failed");
  assert.match(messages.at(-1).text, /provider timed out/i);
  assert.match(messages.at(-1).text, /\/ai/);
});

test("limits conversational state sent to the provider", async () => {
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [
      result({ results: [repositoryRow()] }),
      result({ results: [] }),
      result({ results: [] }),
      result({ results: [] })
    ]
  });
  let providerBody;

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "What is the repository status?",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("api.telegram.org")) {
        const body = await request.json();
        return Response.json({ ok: true, result: request.url.endsWith("/sendChatAction") ? true : { message_id: 1 } });
      }
      providerBody = await request.json();
      return Response.json({ choices: [{ message: { content: "The repository is connected." } }] });
    }
  });

  assert.equal(handled, "conversation_replied");
  const queries = database.statements.filter((statement) => statement.sql.includes("LIMIT ?"));
  assert.equal(queries.some((statement) => statement.bindings.includes(10)), true);
  assert.equal(queries.some((statement) => statement.bindings.includes(20)), true);
  assert.equal(queries.some((statement) => statement.bindings.includes(30)), true);
  assert.equal(providerBody.model, provider.model);
});

test("passes a replied-to Telegram PR notification into the agent context", async () => {
  let providerBody;
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [
      result({ results: [repositoryRow()] }),
      result({ results: [] }),
      result({ results: [] }),
      result({ results: [] })
    ]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "Review and merge the PR.",
    contextText: "New PR - example-org/example-repo\nPR: #73\nIssue: #42 - Fix it\nOpened by: octocat",
    chatId: 6276900263,
    token: "123:test",
    githubAppId: "4355710",
    githubPrivateKey: "private-key",
    githubWebhookSecret: "webhook-secret",
    aiFetcher: async (input, init) => {
      const request = new Request(input, init);
      providerBody = await request.json();
      return Response.json({ choices: [{ message: { content: "I will review it." } }] });
    },
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      return telegramResponse(request);
    }
  });

  assert.equal(handled, "conversation_replied");
  const providerPayload = JSON.stringify(providerBody);
  assert.equal(providerPayload.includes("replyContext"), true);
  assert.equal(providerPayload.includes("PR: #73"), true);
});

test("inherits a confirmed review override from the immediately preceding Telegram question", () => {
  const question = "Since these Dependabot PRs have no linked issue, would you like me to bypass the review requirement and merge them anyway?";
  assert.equal(hasExplicitReviewOverride("Yes", question), true);

  const repositories = [{
    owner: "TrusTrove",
    name: "TrusTrove-contract",
    full_name: "TrusTrove/TrusTrove-contract"
  }];
  const action = parseDeterministicBatchCommand(
    "Yes",
    "Squash PRs 535 through 538 on TrusTrove/TrusTrove-contract\n" + question,
    repositories,
    true
  );
  assert.deepEqual(action?.actions, [{
    kind: "merge_batch",
    repository: "TrusTrove/TrusTrove-contract",
    pullRequestNumbers: [535, 536, 537, 538],
    reviewOverride: true,
    mergeMethod: "squash"
  }]);
});

test("does not treat an affirmative reply as an override without an override question", () => {
  assert.equal(hasExplicitReviewOverride("Yes", "Would you like me to review PR #535?"), false);
});

test("confirms a pending review-and-merge-all request without granting an override", () => {
  const repositories = [{
    owner: "TrusTrove",
    name: "TrusTrove-contract",
    full_name: "TrusTrove/TrusTrove-contract"
  }];
  const question = "I can review and merge the open pull requests in TrusTrove/TrusTrove-contract. Would you like me to proceed with reviewing and merging the eligible ones?";
  const action = parseDeterministicAllOpenCommand(
    "yes",
    question,
    repositories
  );

  assert.deepEqual(action?.actions, [{
    kind: "merge_all_open",
    repository: "TrusTrove/TrusTrove-contract"
  }]);
});

test("parses a direct review-and-merge-all request without calling the model", () => {
  const repositories = [{
    owner: "TrusTrove",
    name: "TrusTrove-contract",
    full_name: "TrusTrove/TrusTrove-contract"
  }];
  const action = parseDeterministicAllOpenCommand(
    "reveiw and merge all the pr in trustrove contract",
    null,
    repositories
  );

  assert.deepEqual(action?.actions, [{
    kind: "merge_all_open",
    repository: "TrusTrove/TrusTrove-contract"
  }]);
});

test("parses a merge-override PR range as a batch instead of only its first number", () => {
  const repositories = [{
    owner: "TrusTrove",
    name: "TrusTrove-contract",
    full_name: "TrusTrove/TrusTrove-contract"
  }];
  const reviewOverride = hasExplicitReviewOverride("merge override pr 664-666 in trustrove contract", null);
  assert.equal(reviewOverride, true);

  const batchAction = parseDeterministicBatchCommand(
    "merge override pr 664-666 in trustrove contract",
    null,
    repositories,
    reviewOverride
  );
  assert.deepEqual(batchAction?.actions, [{
    kind: "merge_batch",
    repository: "TrusTrove/TrusTrove-contract",
    pullRequestNumbers: [664, 665, 666],
    reviewOverride: true
  }]);

  // The single-PR parser must not run first - it would otherwise match on
  // just the "664" in "pr 664-666" and silently drop 665 and 666.
  const singlePrAction = parseDeterministicReviewMergeCommand(
    "merge override pr 664-666 in trustrove contract",
    null,
    repositories,
    reviewOverride
  );
  assert.equal(singlePrAction?.actions[0].pullRequestNumber, 664);
});

test("a dependabot-scoped request does not widen to every open PR", () => {
  // This exact phrasing once approved four unrelated contributor PRs, because the
  // "dependabot" qualifier was dropped and it became "merge ALL open PRs".
  const repositories = [{
    owner: "TrusTrove",
    name: "TrusTrove-contract",
    full_name: "TrusTrove/TrusTrove-contract"
  }];

  const scoped = parseDeterministicAllOpenCommand(
    "merge override all dependabot PRs in trustrove contract",
    null,
    repositories,
    true
  );
  assert.deepEqual(scoped?.actions, [{
    kind: "merge_all_open",
    repository: "TrusTrove/TrusTrove-contract",
    openerFilter: "dependency_bot",
    reviewOverride: true
  }]);
  assert.match(scoped.reply, /dependency-bot/);

  // A genuinely unscoped request must still cover everything.
  const unscoped = parseDeterministicAllOpenCommand(
    "merge all the open PRs in trustrove contract",
    null,
    repositories,
    false
  );
  assert.equal(unscoped?.actions[0].openerFilter, undefined);
});

test("tells the model to stay a PR agent rather than a general chatbot", async () => {
  // It used to count to 100 on request and discuss which model it was. Understanding stays
  // flexible; what it will actually do is scoped to the repositories.
  let providerBody;
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [result({ results: [repositoryRow()] }), result({ results: [] }), result({ results: [] }), result({ results: [] })]
  });

  await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "count 1 to 100 and tell me what model you are",
    chatId: 6276900263,
    token: "123:test",
    aiFetcher: async (input, init) => {
      providerBody = await new Request(input, init).json();
      return Response.json({ choices: [{ message: { content: "That's outside what I do - want me to check your open PRs?" } }] });
    },
    fetcher: async (input, init) => telegramResponse(new Request(input, init))
  });

  const system = providerBody.messages.find((message) => message.role === "system").content;
  assert.match(system, /not a general assistant/);
  assert.match(system, /do not perform it, not even partially/);
  assert.match(system, /Do not reveal or discuss your underlying model/);
  assert.match(system, /typos, shorthand, informal phrasing/);
  assert.doesNotMatch(system, /for ordinary conversation/);
});

test("handles a review-only PR range without going through the model", () => {
  // "review pr 578-589 in trustrove-app" had no deterministic path, fell through to the
  // model, and came back as "the AI provider returned an unsupported response".
  const repositories = [
    { owner: "TrusTrove", name: "TrusTrove-app", full_name: "TrusTrove/TrusTrove-app" }
  ];

  for (const text of [
    "review pr 578-582 in trustrove-app",
    "review pr 578 - 582 in trustrove app",
    "reveiw prs 578 to 582 in trustrove-app"
  ]) {
    const action = parseDeterministicReviewRangeCommand(text, null, repositories);
    assert.deepEqual(action?.actions, [{
      kind: "review_batch",
      repository: "TrusTrove/TrusTrove-app",
      pullRequestNumbers: [578, 579, 580, 581, 582]
    }], text);
  }

  // A range that also says "merge" belongs to the merge parser, not this one.
  assert.equal(
    parseDeterministicReviewRangeCommand("review and merge pr 578-582 in trustrove-app", null, repositories),
    null
  );
});

test("keeps a usable answer when the model emits one unsupported action", async () => {
  // Previously a single bad action threw away the model's whole response, including its
  // reply, and surfaced only "unsupported response".
  const messages = [];
  const database = createDatabase({
    firstResults: [providerRow(), null],
    allResults: [
      result({ results: [repositoryRow()] }),
      result({ results: [] }),
      result({ results: [] }),
      result({ results: [] }),
      result({ results: [repositoryRow()] })
    ]
  });

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "Hold example-org/example-repo PR 73 please.",
    chatId: 6276900263,
    token: "123:test",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("api.telegram.org")) {
        messages.push(await request.json());
        return telegramResponse(request);
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          reply: "Holding #73 now.",
          actions: [
            { kind: "hold", repository: "example-org/example-repo", pullRequestNumber: 73 },
            { kind: "teleport", repository: "example-org/example-repo" }
          ]
        }) } }]
      });
    }
  });

  assert.equal(handled, "conversation_replied");
  const reply = messages.at(-1).text;
  assert.match(reply, /Holding #73 now\./);
  assert.match(reply, /skipped 1 step/);
  // The valid action still ran rather than being discarded with the invalid one.
  assert.equal(database.statements.some((statement) => statement.sql.includes("INSERT INTO pull_request_controls")), true);
});

test("asks which repository instead of going silent when none is named", () => {
  // "merge override all dependabot PRs" with no repository used to return null and fall
  // through to the model, which left the maintainer watching "typing…" with no answer.
  const repositories = [
    { owner: "TrusTrove", name: "TrusTrove-contract", full_name: "TrusTrove/TrusTrove-contract" },
    { owner: "TrusTrove", name: "TrusTrove-app", full_name: "TrusTrove/TrusTrove-app" }
  ];

  const action = parseDeterministicAllOpenCommand(
    "merge override all dependabot PRs",
    null,
    repositories,
    true
  );

  assert.deepEqual(action?.actions, []);
  assert.match(action.reply, /Which repository\?/);
  assert.match(action.reply, /TrusTrove\/TrusTrove-contract/);
});

test("recognizes misspelled dependency-bot qualifiers as scoping", () => {
  const repositories = [{
    owner: "TrusTrove",
    name: "TrusTrove-contract",
    full_name: "TrusTrove/TrusTrove-contract"
  }];

  for (const text of [
    "merge all depandand bot pr in trustrove contract",
    "merge override all dependency PRs in trustrove contract",
    "merge all renovate prs in trustrove contract"
  ]) {
    const action = parseDeterministicAllOpenCommand(text, null, repositories, true);
    assert.equal(action?.actions[0].openerFilter, "dependency_bot", text);
  }
});

test("an explicit squash overrides only missing-issue dependency-bot PRs", () => {
  assert.equal(shouldOverrideDependencyBotMissingIssue({ opener_handle: "dependabot[bot]", status: "missing_linked_issue" }, "squash"), true);
  assert.equal(shouldOverrideDependencyBotMissingIssue({ opener_handle: "renovate[bot]", status: "missing_linked_issue" }, "squash"), true);
  assert.equal(shouldOverrideDependencyBotMissingIssue({ opener_handle: "contributor", status: "missing_linked_issue" }, "squash"), false);
  assert.equal(shouldOverrideDependencyBotMissingIssue({ opener_handle: "dependabot[bot]", status: "needs_changes" }, "squash"), false);
  assert.equal(shouldOverrideDependencyBotMissingIssue({ opener_handle: "dependabot[bot]", status: "missing_linked_issue" }, "merge"), false);
});

test("recognizes merge override and merge without review as explicit overrides", () => {
  assert.equal(hasExplicitReviewOverride("Merge override", null), true);
  assert.equal(hasExplicitReviewOverride("Merge without review", null), true);
});

test("resolves the PR number from an escalation-style reply context without a literal PR prefix", () => {
  const contextText = "⚠️ Multiple issues — TrusTrove/TrusTrove-contract #666\nLinked issues: #616, #123\nOpened by: 69starman\nYour call — reply with the issue number to review against.";

  const withoutReview = parseDeterministicReviewMergeCommand("Merge without review", contextText, [], true);
  assert.deepEqual(withoutReview?.actions, [{
    kind: "review",
    repository: "TrusTrove/TrusTrove-contract",
    pullRequestNumber: 666,
    mergeAfter: true,
    reviewOverride: true
  }]);

  const overrideOnly = parseDeterministicReviewMergeCommand("Merge override", contextText, [], true);
  assert.deepEqual(overrideOnly?.actions, [{
    kind: "review",
    repository: "TrusTrove/TrusTrove-contract",
    pullRequestNumber: 666,
    mergeAfter: true,
    reviewOverride: true
  }]);
});

test("does not fire the review-merge parser on plain review/merge wording without an override", () => {
  const contextText = "⚠️ Multiple issues — TrusTrove/TrusTrove-contract #666\nLinked issues: #616, #123";
  assert.equal(parseDeterministicReviewMergeCommand("Merge override", contextText, [], false), null);
});

test("a merge-without-review reply to a multi-issue escalation skips the automated review entirely", async () => {
  const contextText = "⚠️ Multiple issues — TrusTrove/TrusTrove-contract #666\nLinked issues: #616, #123\nOpened by: 69starman\nYour call — reply with the issue number to review against.";
  const database = createDatabase({
    firstResults: [
      providerRow(),
      { id: 19, maintainer_id: 1, github_repository_id: 987654, github_installation_id: 222333444, owner: "TrusTrove", name: "TrusTrove-contract", full_name: "TrusTrove/TrusTrove-contract", merge_permission: 0, merge_method: "squash", review_strictness: "standard", custom_guidance: null, connected_mcp_json: "[]", active: 1, created_at: "2026-08-26", updated_at: "2026-08-26" }
    ],
    allResults: [
      result({ results: [{
        id: 19, maintainer_id: 1, github_repository_id: 987654, github_installation_id: 222333444,
        owner: "TrusTrove", name: "TrusTrove-contract", full_name: "TrusTrove/TrusTrove-contract",
        merge_permission: 0, merge_method: "squash", review_strictness: "standard", custom_guidance: null,
        connected_mcp_json: "[]", active: 1, created_at: "2026-08-26", updated_at: "2026-08-26"
      }] })
    ]
  });
  const githubRequests = [];
  const messages = [];

  const handled = await handleConversationalTelegramMessage({
    database,
    maintainerId: 1,
    encryptionKey,
    text: "Merge without review",
    contextText,
    chatId: 6276900263,
    token: "123:test",
    githubAppId: "4355710",
    githubPrivateKey,
    githubWebhookSecret: "webhook-secret",
    aiFetcher: async () => {
      throw new Error("The AI provider must not be called for a deterministic override reply");
    },
    githubFetcher: async (input, init) => {
      const request = new Request(input, init);
      githubRequests.push(request);

      if (request.url.endsWith("/access_tokens")) {
        return Response.json({ token: "ghs_example-installation-token", expires_at: "2026-08-16T13:00:00Z" }, { status: 201 });
      }
      if (request.url.endsWith("/pulls/666")) {
        return Response.json({ state: "open", draft: false, head: { sha: "abc123" }, mergeable: true });
      }
      if (request.url.includes("/issues/666/comments?per_page=100")) return Response.json([]);
      if (request.url.endsWith("/issues/666/comments")) {
        return Response.json({ id: 991, html_url: "https://github.com/TrusTrove/TrusTrove-contract/pull/666#issuecomment-991" });
      }
      throw new Error("Unexpected GitHub request: " + request.url);
    },
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      messages.push(request);
      return telegramResponse(request);
    }
  });

  assert.equal(handled, "conversation_replied");
  // The buggy behavior re-derives linked issues from the PR body and re-escalates;
  // asserting no /issues/616 or /issues/123 lookup happened proves the automated
  // review was skipped rather than re-run.
  assert.equal(githubRequests.some((request) => /\/issues\/(616|123)$/.test(request.url)), false);
  const finalMessage = messages.at(-1);
  const finalBody = await finalMessage.json();
  assert.match(finalBody.text, /Skipping the automated review/);
  assert.match(finalBody.text, /Merge blocked - merging is disabled/);
});

function providerRow() {
  return {
    base_url: provider.baseUrl,
    model: provider.model,
    api_key_ciphertext: encryptedProviderKey.ciphertext,
    api_key_nonce: encryptedProviderKey.nonce,
    api_key_version: encryptedProviderKey.version
  };
}

function repositoryRow() {
  return {
    id: 19,
    maintainer_id: 1,
    github_repository_id: 987654,
    github_installation_id: 222333444,
    owner: "example-org",
    name: "example-repo",
    full_name: "example-org/example-repo",
    merge_permission: 0,
    merge_method: "squash",
    review_strictness: "standard",
    custom_guidance: null,
    connected_mcp_json: "[]",
    active: 1,
    created_at: "2026-08-18",
    updated_at: "2026-08-18"
  };
}

function createDatabase({ firstResults = [], allResults = [] } = {}) {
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
        async all() {
          return allResults.shift() ?? result();
        },
        async run() {
          return result({ changes: 1, lastRowId: 1 });
        }
      };
      database.statements.push(statement);
      return statement;
    }
  };
  return database;
}

function telegramResponse(request) {
  return Response.json({
    ok: true,
    result: request.url.endsWith("/sendChatAction") ? true : { message_id: 1 }
  });
}

function result({ changes = 0, results = [], lastRowId = 0 } = {}) {
  return { results, meta: { changes, last_row_id: lastRowId } };
}
