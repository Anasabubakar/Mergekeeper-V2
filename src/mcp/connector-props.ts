export type GitHubMcpProps = {
  installationId: number;
  owner: string;
  repository: string;
};

export type TelegramMcpProps = {
  chatId: number;
};

export function validateGitHubMcpProps(value: unknown): GitHubMcpProps {
  if (!isRecord(value)) {
    throw new TypeError("GitHub MCP connector props are required");
  }

  if ("token" in value || "installationToken" in value || "privateKey" in value) {
    throw new TypeError("GitHub MCP connector props must not contain credentials");
  }

  const installationId = value.installationId;
  const owner = value.owner;
  const repository = value.repository;

  if (!isPositiveSafeInteger(installationId)) {
    throw new TypeError("GitHub MCP installation ID must be a positive integer");
  }

  assertRepositorySegment(owner, "GitHub MCP repository owner");
  assertRepositorySegment(repository, "GitHub MCP repository name");

  return { installationId, owner, repository };
}

export function validateTelegramMcpProps(value: unknown): TelegramMcpProps {
  if (!isRecord(value) || !isPositiveSafeInteger(value.chatId)) {
    throw new TypeError("Telegram MCP chat ID must be a positive integer");
  }

  if ("token" in value || "botToken" in value) {
    throw new TypeError("Telegram MCP connector props must not contain credentials");
  }

  return { chatId: value.chatId };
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

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
