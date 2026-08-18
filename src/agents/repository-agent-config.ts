export type RepositoryAgentConfig = {
  maintainerId: number;
  repositoryId: number;
  githubInstallationId: number;
  owner: string;
  name: string;
  fullName: string;
  telegramChatId: number;
};

export function validateRepositoryAgentConfig(value: unknown): RepositoryAgentConfig {
  if (!isRecord(value)) {
    throw new TypeError("Repository agent configuration is required");
  }

  const config = {
    maintainerId: value.maintainerId,
    repositoryId: value.repositoryId,
    githubInstallationId: value.githubInstallationId,
    owner: value.owner,
    name: value.name,
    fullName: value.fullName,
    telegramChatId: value.telegramChatId
  };

  if (!isPositiveSafeInteger(config.maintainerId)) {
    throw new TypeError("Repository agent maintainer ID must be a positive integer");
  }
  if (!isPositiveSafeInteger(config.repositoryId)) {
    throw new TypeError("Repository agent repository ID must be a positive integer");
  }
  if (!isPositiveSafeInteger(config.githubInstallationId)) {
    throw new TypeError("Repository agent installation ID must be a positive integer");
  }
  if (!isPositiveSafeInteger(config.telegramChatId)) {
    throw new TypeError("Repository agent Telegram chat ID must be a positive integer");
  }

  assertRepositorySegment(config.owner, "Repository agent owner");
  assertRepositorySegment(config.name, "Repository agent name");
  assertFullName(config.fullName);

  if (config.fullName !== `${config.owner}/${config.name}`) {
    throw new TypeError("Repository agent full name must match owner and name");
  }

  return config as RepositoryAgentConfig;
}

export function repositoryAgentInstanceName(maintainerId: number, repositoryId: number): string {
  if (!isPositiveSafeInteger(maintainerId) || !isPositiveSafeInteger(repositoryId)) {
    throw new TypeError("Repository agent IDs must be positive integers");
  }

  const digest = createHash("sha256")
    .update(`mergekeeper:repository:${maintainerId}:${repositoryId}`, "utf8")
    .digest("hex")
    .slice(0, 24);

  return `repo-${digest}`;
}

export function repositoryAgentCallbackPath(maintainerId: number, repositoryId: number): string {
  return `mcp/oauth/${repositoryAgentInstanceName(maintainerId, repositoryId)}`;
}

function assertRepositorySegment(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("/") ||
    /\s/.test(value)
  ) {
    throw new TypeError(`${label} must be a non-empty path segment`);
  }
}

function assertFullName(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(value)) {
    throw new TypeError("Repository agent full name must be owner/name");
  }
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
import { createHash } from "node:crypto";
