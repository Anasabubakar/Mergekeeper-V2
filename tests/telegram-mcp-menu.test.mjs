import assert from "node:assert/strict";
import test from "node:test";

import {
  handleMcpTelegramCallback,
  handleMcpTelegramInput,
  sendMcpOwners
} from "../src/telegram/mcp-menu.ts";

const context = {
  database: null,
  maintainerId: 7,
  chatId: 6276900263,
  token: "telegram-token",
  callbackHost: "https://mergekeeper.example",
  repositoryAgentNamespace: {}
};

test("opens the MCP owner menu", async () => {
  const messages = [];
  const database = createDatabase({ allResults: [[repositoryRow()]] });

  await sendMcpOwners({ ...context, database, fetcher: telegramFetcher(messages) });

  assert.equal(messages[0].method, "sendMessage");
  assert.deepEqual(messages[0].reply_markup.inline_keyboard, [[{
    text: "example-org",
    callback_data: "mk:mcp:o:example-org:0"
  }]]);
});

test("shows GitHub and Telegram defaults plus remote MCP controls", async () => {
  const messages = [];
  const repository = repositoryRow({
    connectedMcpJson: '["https://mcp.example.com/tools"]'
  });
  const agent = agentStub({
    statuses: [
      { id: "github", label: "GitHub", state: "ready", authUrl: null },
      { id: "telegram", label: "Telegram", state: "ready", authUrl: null },
      { id: "remote-aaaaaaaaaaaaaaaaaaaa", label: "mcp.example.com", state: "ready", authUrl: null }
    ]
  });

  const handled = await handleMcpTelegramCallback({
    data: "mk:mcp:r:19:show",
    messageId: 42,
    context: { ...context, database: createDatabase({ allResults: [[repository]] }), fetcher: telegramFetcher(messages) },
    agentFactory: () => agent
  });

  assert.equal(handled, "mcp_servers_shown");
  assert.match(messages[0].text, /MCP servers - example-org\/example-repo/);
  assert.match(messages[0].text, /GitHub/);
  assert.match(messages[0].text, /Telegram/);
  assert.equal(messages[0].reply_markup.inline_keyboard[0][0].callback_data, "mk:mcp:r:19:add");
});

test("starts the remote MCP URL input from the add control", async () => {
  const messages = [];
  const database = createDatabase({
    allResults: [[repositoryRow()]],
    firstResults: [{ maintainer_id: 7, repo_id: 19, input_kind: "remote_mcp_url", full_name: "example-org/example-repo" }]
  });

  const handled = await handleMcpTelegramCallback({
    data: "mk:mcp:r:19:add",
    messageId: 42,
    context: { ...context, database, fetcher: telegramFetcher(messages) },
    agentFactory: () => agentStub()
  });

  assert.equal(handled, "mcp_url_requested");
  assert.match(messages[0].text, /Send the HTTPS MCP endpoint URL/);
  assert.equal(messages[0].reply_markup.inline_keyboard[0][0].callback_data, "mk:mcp:r:19:cancel");
});

test("keeps an invalid MCP URL in the input session", async () => {
  const messages = [];
  const repository = repositoryRow();
  const handled = await handleMcpTelegramInput({
    text: "http://mcp.example.com/tools",
    session: {
      maintainerId: 7,
      repositoryId: 19,
      repositoryFullName: repository.full_name,
      inputKind: "remote_mcp_url"
    },
    context: { ...context, database: createDatabase({ firstResults: [repository] }), fetcher: telegramFetcher(messages) },
    agentFactory: () => agentStub()
  });

  assert.equal(handled, "mcp_url_rejected");
  assert.match(messages[0].text, /HTTPS/);
});

test("persists a valid MCP URL and reports OAuth authorization when required", async () => {
  const messages = [];
  const repository = repositoryRow();
  const updated = repositoryRow({ connectedMcpJson: '["https://mcp.example.com/tools"]' });
  const agent = agentStub({
    addResult: {
      id: "remote-aaaaaaaaaaaaaaaaaaaa",
      label: "mcp.example.com",
      url: "https://mcp.example.com/tools",
      state: "authenticating",
      authUrl: "https://mcp.example.com/oauth"
    }
  });
  const database = createDatabase({ firstResults: [repository, repository, updated] });

  const handled = await handleMcpTelegramInput({
    text: "https://mcp.example.com/tools",
    session: {
      maintainerId: 7,
      repositoryId: 19,
      repositoryFullName: repository.full_name,
      inputKind: "remote_mcp_url"
    },
    context: { ...context, database, fetcher: telegramFetcher(messages) },
    agentFactory: () => agent
  });

  assert.equal(handled, "mcp_authorization_required");
  assert.equal(agent.addCalls[0], "https://mcp.example.com/tools");
  assert.equal(messages[0].reply_markup.inline_keyboard[0][0].url, "https://mcp.example.com/oauth");
  const update = database.statements.find((statement) => statement.sql.includes("SET connected_mcp_json"));
  assert.deepEqual(update.bindings, ['["https://mcp.example.com/tools"]', 7, 19]);
});

function agentStub({ statuses = [], addResult = null } = {}) {
  return {
    configure: async () => undefined,
    getMcpStatus: async () => statuses,
    syncRemoteMcpServers: async () => statuses,
    addCalls: [],
    addRemoteMcpServer: async function (url) {
      this.addCalls.push(url);
      return addResult ?? {
        id: "remote-aaaaaaaaaaaaaaaaaaaa",
        label: "mcp.example.com",
        url,
        state: "ready",
        authUrl: null
      };
    },
    removeRemoteMcpServer: async () => undefined
  };
}

function createDatabase({ firstResults = [], allResults = [] } = {}) {
  const database = { statements: [], firstResults: [...firstResults], allResults: [...allResults] };
  database.prepare = (sql) => {
    const statement = {
      sql,
      bindings: [],
      bind(...bindings) {
        this.bindings = bindings;
        return this;
      },
      async first() {
        return database.firstResults.length > 0 ? database.firstResults.shift() : null;
      },
      async all() {
        return { results: database.allResults.length > 0 ? database.allResults.shift() : [] };
      },
      async run() {
        return { success: true, meta: { changes: 1 } };
      }
    };
    database.statements.push(statement);
    return statement;
  };
  return database;
}

function telegramFetcher(messages) {
  return async (input, init) => {
    const method = new URL(input).pathname.split("/").at(-1);
    messages.push({ method, ...JSON.parse(init.body) });
    return Response.json({ ok: true, result: { message_id: messages.length } });
  };
}

function repositoryRow({ connectedMcpJson = "[]" } = {}) {
  return {
    id: 19,
    maintainer_id: 7,
    github_repository_id: 987673,
    github_installation_id: 222333444,
    owner: "example-org",
    name: "example-repo",
    full_name: "example-org/example-repo",
    merge_permission: 0,
    merge_method: "squash",
    review_strictness: "standard",
    custom_guidance: null,
    connected_mcp_json: connectedMcpJson,
    active: 1,
    created_at: "2026-08-16 12:00:00",
    updated_at: "2026-08-16 12:00:00"
  };
}
