import { Agent, callable } from "agents";

import type { GitHubMcpAgent } from "../mcp/github-agent.ts";
import type { TelegramMcpAgent } from "../mcp/telegram-agent.ts";
import {
  type RepositoryAgentConfig,
  validateRepositoryAgentConfig
} from "./repository-agent-config.ts";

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
  getMcpStatus(): Array<{
    id: string;
    name: string;
    serverUrl: string;
    state: string;
    error: string | null;
  }> {
    const servers = this.getMcpServers().servers;

    return Object.entries(servers).map(([id, server]) => ({
      id,
      name: server.name,
      serverUrl: server.server_url,
      state: server.state,
      error: server.error
    }));
  }
}
