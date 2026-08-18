import { clearAiProviderSetup } from "../db/ai-provider.ts";
import {
  addRepositoryRemoteMcpServer,
  findRepositoryById,
  listActiveRepositories,
  removeRepositoryRemoteMcpServer,
  type RepositoryRow
} from "../db/operations.ts";
import {
  clearTelegramInputSession,
  startRemoteMcpUrlInput,
  type TelegramInputSession
} from "../db/telegram-input.ts";
import { getRepositoryAgentStub } from "../agents/repository-agent-client.ts";
import type { RepositoryAgentConfig } from "../agents/repository-agent-config.ts";
import type { RepositoryMcpStatus } from "../agents/repository-agent.ts";
import { parseConnectedMcpJson, parseRemoteMcpServerUrl } from "../mcp/remote-server.ts";
import {
  editTelegramMessage,
  sendTelegramMessage,
  type TelegramReplyMarkup
} from "./bot-api.ts";

const CALLBACK_PREFIX = "mk:mcp:";
const REPOSITORIES_PER_PAGE = 8;

export interface McpTelegramContext {
  database: D1Database;
  maintainerId: number;
  chatId: number;
  token: string;
  callbackHost: string;
  repositoryAgentNamespace: DurableObjectNamespace;
  fetcher?: typeof fetch;
}

export interface RepositoryAgentClient {
  configure(input: RepositoryAgentConfig): Promise<unknown>;
  getMcpStatus(): Promise<RepositoryMcpStatus[]>;
  addRemoteMcpServer(
    url: string,
    callbackHost: string
  ): Promise<{ id: string; label: string; url: string; state: string; authUrl: string | null }>;
  removeRemoteMcpServer(serverId: string): Promise<void>;
  syncRemoteMcpServers(urls: string[], callbackHost: string): Promise<RepositoryMcpStatus[]>;
}

export type RepositoryAgentClientFactory = (
  context: McpTelegramContext,
  repository: RepositoryRow
) => RepositoryAgentClient;

export async function sendMcpOwners(context: McpTelegramContext): Promise<void> {
  const repositories = await listActiveRepositories(context.database, context.maintainerId);
  await sendTelegramMessage({
    token: context.token,
    chatId: context.chatId,
    ...mcpOwnersView(repositories),
    fetcher: context.fetcher
  });
}

export async function handleMcpTelegramCallback({
  data,
  messageId,
  context,
  agentFactory = defaultAgentFactory
}: {
  data: string;
  messageId: number;
  context: McpTelegramContext;
  agentFactory?: RepositoryAgentClientFactory;
}): Promise<string | null> {
  if (!data.startsWith(CALLBACK_PREFIX)) {
    return null;
  }

  const repositories = await listActiveRepositories(context.database, context.maintainerId);

  if (data === `${CALLBACK_PREFIX}owners`) {
    await editTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      messageId,
      ...mcpOwnersView(repositories),
      fetcher: context.fetcher
    });
    return "mcp_owners_shown";
  }

  const ownerSelection = parseOwnerSelection(data);
  if (ownerSelection !== null) {
    const owned = repositories.filter(
      (repository) => repository.owner.toLowerCase() === ownerSelection.owner.toLowerCase()
    );
    await editTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      messageId,
      ...mcpRepositoriesView(ownerSelection.owner, owned, ownerSelection.page),
      fetcher: context.fetcher
    });
    return "mcp_repositories_shown";
  }

  const selection = parseRepositorySelection(data);
  if (selection === null) {
    throw new TypeError("Unsupported Telegram MCP callback data");
  }

  const repository = repositories.find((item) => item.id === selection.repositoryId);
  if (repository === undefined) {
    await editTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      messageId,
      text: "Repository is no longer connected.",
      replyMarkup: backToOwnersMarkup(),
      fetcher: context.fetcher
    });
    return "mcp_repository_not_connected";
  }

  const agent = agentFactory(context, repository);

  if (selection.action === "add") {
    await clearAiProviderSetup(context.database, context.maintainerId);
    await clearTelegramInputSession(context.database, context.maintainerId);
    const session = await startRemoteMcpUrlInput(
      context.database,
      context.maintainerId,
      repository.id
    );

    if (session === null) {
      throw new Error("Remote MCP input session could not be started");
    }

    await editTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      messageId,
      text: `Send the HTTPS MCP endpoint URL for ${repository.full_name}.`,
      replyMarkup: {
        inline_keyboard: [[{
          text: "Cancel",
          callback_data: `${CALLBACK_PREFIX}r:${repository.id}:cancel`
        }]]
      },
      fetcher: context.fetcher
    });
    return "mcp_url_requested";
  }

  if (selection.action === "cancel") {
    await clearTelegramInputSession(context.database, context.maintainerId);
    await editTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      messageId,
      ...(await repositoryMcpView(context, repository, agentFactory)),
      fetcher: context.fetcher
    });
    return "mcp_add_cancelled";
  }

  if (selection.action === "remove") {
    if (selection.serverId === undefined) {
      throw new TypeError("Remote MCP server ID is required");
    }
    const remoteServers = parseConnectedMcpJson(repository.connected_mcp_json);
    if (!remoteServers.some((server) => server.id === selection.serverId)) {
      throw new TypeError("Remote MCP server is not connected to this repository");
    }

    await ensureRepositoryAgent(agent, context, repository);
    await agent.removeRemoteMcpServer(selection.serverId);
    const updated = await removeRepositoryRemoteMcpServer(
      context.database,
      context.maintainerId,
      repository.id,
      selection.serverId
    );

    if (updated === null) {
      throw new Error("Repository was not available after removing the MCP server");
    }

    await editTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      messageId,
      ...(await repositoryMcpView(context, updated, agentFactory)),
      fetcher: context.fetcher
    });
    return "mcp_server_removed";
  }

  await editTelegramMessage({
    token: context.token,
    chatId: context.chatId,
    messageId,
    ...(await repositoryMcpView(context, repository, agentFactory)),
    fetcher: context.fetcher
  });
  return "mcp_servers_shown";
}

export async function handleMcpTelegramInput({
  text,
  context,
  session,
  agentFactory = defaultAgentFactory
}: {
  text: string;
  context: McpTelegramContext;
  session: TelegramInputSession;
  agentFactory?: RepositoryAgentClientFactory;
}): Promise<"mcp_connected" | "mcp_authorization_required" | "mcp_url_rejected" | "mcp_connection_failed"> {
  if (session.inputKind !== "remote_mcp_url") {
    throw new TypeError("Telegram input session is not a remote MCP setup");
  }

  const repository = await findRepositoryById(
    context.database,
    context.maintainerId,
    session.repositoryId
  );

  if (repository === null || repository.active !== 1) {
    await clearTelegramInputSession(context.database, context.maintainerId);
    await sendTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      text: "Repository is no longer connected.",
      fetcher: context.fetcher
    });
    return "mcp_connection_failed";
  }

  let server;
  try {
    server = parseRemoteMcpServerUrl(text);
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }

    await sendTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      text: `${error.message}. Send another HTTPS MCP endpoint URL, or cancel.`,
      fetcher: context.fetcher
    });
    return "mcp_url_rejected";
  }

  const agent = agentFactory(context, repository);

  try {
    await ensureRepositoryAgent(agent, context, repository);
    const result = await agent.addRemoteMcpServer(server.url, context.callbackHost);
    const persisted = await addRepositoryRemoteMcpServer(
      context.database,
      context.maintainerId,
      repository.id,
      server.url
    );

    if (persisted === null) {
      await agent.removeRemoteMcpServer(result.id);
      throw new Error("Repository was not available after adding the MCP server");
    }

    await clearTelegramInputSession(context.database, context.maintainerId);

    if (result.state === "authenticating" && result.authUrl !== null) {
      await sendTelegramMessage({
        token: context.token,
        chatId: context.chatId,
        text: [`MCP authorization required - ${repository.full_name}`, `Server: ${server.label}`].join("\n"),
        replyMarkup: {
          inline_keyboard: [[{ text: "Authorize", url: result.authUrl }]]
        },
        fetcher: context.fetcher
      });
      return "mcp_authorization_required";
    }

    await sendTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      text: [`MCP connected - ${repository.full_name}`, `Server: ${server.label}`].join("\n"),
      fetcher: context.fetcher
    });
    return "mcp_connected";
  } catch (error) {
    console.error(JSON.stringify({
      event: "remote_mcp_connection_failed",
      repositoryId: repository.id,
      message: error instanceof Error ? error.message : "unknown_error"
    }));
    await sendTelegramMessage({
      token: context.token,
      chatId: context.chatId,
      text: `MCP connection failed - ${server.label}. Check the URL and try again.`,
      fetcher: context.fetcher
    });
    return "mcp_connection_failed";
  }
}

async function repositoryMcpView(
  context: McpTelegramContext,
  repository: RepositoryRow,
  agentFactory: RepositoryAgentClientFactory
): Promise<{ text: string; replyMarkup: TelegramReplyMarkup }> {
  const agent = agentFactory(context, repository);
  let statuses: RepositoryMcpStatus[] = [];

  try {
    await ensureRepositoryAgent(agent, context, repository);
    await agent.syncRemoteMcpServers(
      parseConnectedMcpJson(repository.connected_mcp_json).map((server) => server.url),
      context.callbackHost
    );
    statuses = await agent.getMcpStatus();
  } catch (error) {
    console.error(JSON.stringify({
      event: "remote_mcp_status_failed",
      repositoryId: repository.id,
      message: error instanceof Error ? error.message : "unknown_error"
    }));
  }

  const servers = parseConnectedMcpJson(repository.connected_mcp_json);
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  const lines = [
    `MCP servers - ${repository.full_name}`,
    formatStatusLine("GitHub", statusById.get("github")),
    formatStatusLine("Telegram", statusById.get("telegram")),
    "Remote:"
  ];

  if (servers.length === 0) {
    lines.push("none");
  } else {
    for (const server of servers) {
      lines.push(formatStatusLine(server.label, statusById.get(server.id)));
    }
  }

  const rows: TelegramReplyMarkup["inline_keyboard"] = [
    [{ text: "Add remote MCP", callback_data: `${CALLBACK_PREFIX}r:${repository.id}:add` }]
  ];

  for (const server of servers) {
    const status = statusById.get(server.id);
    if (status?.state === "authenticating" && status.authUrl !== null) {
      rows.push([{ text: `Authorize ${server.label}`, url: status.authUrl }]);
    }
    rows.push([{ text: `Remove ${server.label}`, callback_data: `${CALLBACK_PREFIX}r:${repository.id}:remove:${server.id}` }]);
  }

  rows.push([{ text: "Back", callback_data: `${CALLBACK_PREFIX}o:${repository.owner}:0` }]);
  return { text: lines.join("\n"), replyMarkup: { inline_keyboard: rows } };
}

async function ensureRepositoryAgent(
  agent: RepositoryAgentClient,
  context: McpTelegramContext,
  repository: RepositoryRow
): Promise<void> {
  await agent.configure({
    maintainerId: context.maintainerId,
    repositoryId: repository.id,
    githubInstallationId: repository.github_installation_id,
    owner: repository.owner,
    name: repository.name,
    fullName: repository.full_name,
    telegramChatId: context.chatId
  });
}

function defaultAgentFactory(
  context: McpTelegramContext,
  repository: RepositoryRow
): RepositoryAgentClient {
  return getRepositoryAgentStub(
    context.repositoryAgentNamespace,
    context.maintainerId,
    repository.id
  ) as unknown as RepositoryAgentClient;
}

function mcpOwnersView(repositories: RepositoryRow[]): { text: string; replyMarkup: TelegramReplyMarkup } {
  const owners = [...new Set(repositories.map((repository) => repository.owner))].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" })
  );

  return owners.length === 0
    ? { text: "No connected repositories.", replyMarkup: { inline_keyboard: [] } }
    : {
        text: "Choose a repository owner.",
        replyMarkup: {
          inline_keyboard: owners.map((owner) => [{ text: owner, callback_data: `${CALLBACK_PREFIX}o:${owner}:0` }])
        }
      };
}

function mcpRepositoriesView(
  owner: string,
  repositories: RepositoryRow[],
  requestedPage: number
): { text: string; replyMarkup: TelegramReplyMarkup } {
  const pageCount = Math.max(1, Math.ceil(repositories.length / REPOSITORIES_PER_PAGE));
  const page = Math.min(requestedPage, pageCount - 1);
  const rows: TelegramReplyMarkup["inline_keyboard"] = repositories
    .slice(page * REPOSITORIES_PER_PAGE, (page + 1) * REPOSITORIES_PER_PAGE)
    .map((repository) => [{ text: repository.name, callback_data: `${CALLBACK_PREFIX}r:${repository.id}:show` }]);

  const pagination = [];
  if (page > 0) pagination.push({ text: "Previous", callback_data: `${CALLBACK_PREFIX}o:${owner}:${page - 1}` });
  if (page + 1 < pageCount) pagination.push({ text: "Next", callback_data: `${CALLBACK_PREFIX}o:${owner}:${page + 1}` });
  if (pagination.length > 0) rows.push(pagination);
  rows.push([{ text: "Back", callback_data: `${CALLBACK_PREFIX}owners` }]);

  return {
    text: repositories.length === 0 ? `No connected repositories for ${owner}.` : `${owner} repositories - page ${page + 1} of ${pageCount}`,
    replyMarkup: { inline_keyboard: rows }
  };
}

function formatStatusLine(label: string, status: RepositoryMcpStatus | undefined): string {
  if (status === undefined) return `⚠️ ${label}: unavailable`;
  const marker = status.state === "ready" ? "✅" : status.state === "failed" ? "❌" : "⚠️";
  return `${marker} ${label}: ${status.state}`;
}

function backToOwnersMarkup(): TelegramReplyMarkup {
  return { inline_keyboard: [[{ text: "Back", callback_data: `${CALLBACK_PREFIX}owners` }]] };
}

function parseOwnerSelection(data: string): { owner: string; page: number } | null {
  const match = /^mk:mcp:o:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})):(\d{1,5})$/.exec(data);
  return match === null ? null : { owner: match[1], page: Number.parseInt(match[2], 10) };
}

function parseRepositorySelection(data: string): {
  repositoryId: number;
  action: "show" | "add" | "cancel" | "remove";
  serverId?: string;
} | null {
  const match = /^mk:mcp:r:(\d{1,15}):(show|add|cancel|remove(?::(remote-[a-f0-9]{20}))?)$/.exec(data);
  if (match === null) return null;
  const repositoryId = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) return null;
  const action = match[2].startsWith("remove") ? "remove" : (match[2] as "show" | "add" | "cancel");
  return { repositoryId, action, serverId: action === "remove" ? match[3] : undefined };
}
