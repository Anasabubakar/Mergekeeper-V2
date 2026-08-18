import { Agent, callable } from "agents";

import type { GitHubMcpAgent } from "../mcp/github-agent.ts";
import type { TelegramMcpAgent } from "../mcp/telegram-agent.ts";
import {
  type RepositoryAgentConfig,
  repositoryAgentCallbackPath,
  validateRepositoryAgentConfig
} from "./repository-agent-config.ts";
import { parseRemoteMcpServerUrl } from "../mcp/remote-server.ts";

export interface RepositoryMcpStatus {
  id: string;
  name: string;
  serverUrl: string;
  authUrl: string | null;
  state: string;
  error: string | null;
}

export interface RepositoryAgentState {
  schemaVersion: 2;
  maintainerId: number | null;
  repositoryId: number | null;
  githubInstallationId: number | null;
  owner: string | null;
  name: string | null;
  fullName: string | null;
  telegramChatId: number | null;
}

export class RepositoryAgent extends Agent<Env, RepositoryAgentState> {
  static options = { sendIdentityOnConnect: false };

  initialState: RepositoryAgentState = {
    schemaVersion: 2,
    maintainerId: null,
    repositoryId: null,
    githubInstallationId: null,
    owner: null,
    name: null,
    fullName: null,
    telegramChatId: null
  };

  onStart(): void {
    this.mcp.configureOAuthCallback({
      customHandler: (result) =>
        new Response(result.authSuccess ? "MergeKeeper MCP connection complete." : "MergeKeeper MCP connection failed.", {
          status: result.authSuccess ? 200 : 400,
          headers: { "content-type": "text/plain; charset=utf-8" }
        })
    });
  }

  @callable()
  async configure(input: RepositoryAgentConfig): Promise<RepositoryAgentState> {
    const config = validateRepositoryAgentConfig(input);

    this.setState({
      schemaVersion: 2,
      maintainerId: config.maintainerId,
      repositoryId: config.repositoryId,
      githubInstallationId: config.githubInstallationId,
      owner: config.owner,
      name: config.name,
      fullName: config.fullName,
      telegramChatId: config.telegramChatId
    });

    await this.addMcpServer(
      "github",
      this.env.GITHUB_MCP as unknown as DurableObjectNamespace<GitHubMcpAgent>,
      {
      id: "github",
      props: {
        installationId: config.githubInstallationId,
        owner: config.owner,
        repository: config.name
      }
      }
    );

    await this.addMcpServer(
      "telegram",
      this.env.TELEGRAM_MCP as unknown as DurableObjectNamespace<TelegramMcpAgent>,
      {
        id: "telegram",
        props: { chatId: config.telegramChatId }
      }
    );

    return this.state;
  }

  @callable()
  getMcpStatus(): RepositoryMcpStatus[] {
    const servers = this.getMcpServers().servers;

    return Object.entries(servers).map(([id, server]) => ({
      id,
      name: server.name,
      serverUrl: server.server_url,
      authUrl: server.auth_url,
      state: server.state,
      error: server.error
    }));
  }

  @callable()
  async addRemoteMcpServer(
    url: string,
    callbackHost: string
  ): Promise<{ id: string; label: string; url: string; state: string; authUrl: string | null }> {
    const server = parseRemoteMcpServerUrl(url);
    const host = validateCallbackHost(callbackHost);
    const maintainerId = this.state.maintainerId;
    const repositoryId = this.state.repositoryId;

    if (maintainerId === null || repositoryId === null) {
      throw new Error("Repository agent must be configured before adding remote MCP servers");
    }

    const result = await this.addMcpServer(server.label, server.url, {
      id: server.id,
      callbackHost: host,
      callbackPath: repositoryAgentCallbackPath(maintainerId, repositoryId),
      transport: { type: "streamable-http" }
    });

    return {
      id: server.id,
      label: server.label,
      url: server.url,
      state: result.state,
      authUrl: result.state === "authenticating" ? result.authUrl : null
    };
  }

  @callable()
  async removeRemoteMcpServer(serverId: string): Promise<void> {
    if (!/^remote-[a-f0-9]{20}$/.test(serverId)) {
      throw new TypeError("Remote MCP server ID is invalid");
    }

    await this.removeMcpServer(serverId);
  }

  @callable()
  async syncRemoteMcpServers(
    urls: string[],
    callbackHost: string
  ): Promise<RepositoryMcpStatus[]> {
    if (!Array.isArray(urls)) {
      throw new TypeError("Remote MCP URLs must be an array");
    }

    const desired = urls.map((url) => parseRemoteMcpServerUrl(url));
    const desiredIds = new Set(desired.map((server) => server.id));
    const current = Object.values(this.getMcpServers().servers).filter(
      (server) => server.server_url.startsWith("http") && server.server_url !== ""
    );

    for (const server of desired) {
      const existing = current.find((item) => item.server_url === server.url);
      if (existing === undefined) {
        await this.addRemoteMcpServer(server.url, callbackHost);
      }
    }

    for (const server of current) {
      const id = Object.entries(this.getMcpServers().servers).find(
        ([, item]) => item.server_url === server.server_url
      )?.[0];

      if (id !== undefined && !desiredIds.has(id)) {
        await this.removeMcpServer(id);
      }
    }

    return this.getMcpStatus().filter((server) => server.id.startsWith("remote-"));
  }
}

function validateCallbackHost(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError("MCP callback host must be a valid URL");
  }

  if (parsed.protocol !== "https:" || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new TypeError("MCP callback host must be an HTTPS origin");
  }

  return parsed.origin;
}
