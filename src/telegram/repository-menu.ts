import { usesOssPolicy } from "../review/oss-policy.ts";
import {
  listActiveRepositories,
  updateRepositoryConfig,
  type RepositoryRow
} from "../db/operations.ts";
import { clearAiProviderSetup } from "../db/ai-provider.ts";
import {
  clearTelegramInputSession,
  startRepositoryGuidanceInput
} from "../db/telegram-input.ts";
import {
  editTelegramMessage,
  MERGEKEEPER_BOT_COMMANDS,
  sendTelegramMessage,
  setTelegramCommands,
  type TelegramReplyMarkup
} from "./bot-api.ts";

const REPOSITORIES_PER_PAGE = 8;
const CALLBACK_PREFIX = "mk:";
type RepositoryMenuAction =
  | "show"
  | "merge"
  | "method"
  | "strictness"
  | "guidance_set"
  | "guidance_clear"
  | "depbot"
  | "guidance_cancel";

export async function sendTelegramHelp({
  token,
  chatId,
  fetcher
}: TelegramMessageContext): Promise<void> {
  await sendTelegramMessage({
    token,
    chatId,
    text: [
      "MergeKeeper commands",
      "/repo - Repository settings",
      "/status - Connection status",
      "/on - Resume automatic processing",
      "/off - Pause automatic processing (saves KV/API usage)",
      "/check [owner/repo] - Check all open PR statuses",
      "/stop - Stop the active PR batch",
      "/groups - Telegram group review settings",
      "/ai - AI provider settings",
      "/mcp - MCP server settings",
      "/group_reviews enable <chat_id> - Enable PR reviews in a group",
      "/group_reviews disable <chat_id> - Disable PR reviews in a group",
      "In a group: /mergekeeper_on or /mergekeeper_off",
      "Review in a group: @MergeKeeperBot <PR link> [more PR links]",
      "/connect - Connect a GitHub installation",
      "/help - Show this guide",
      "",
      "On GitHub: comment @MergeKeeperBot review on a PR to ask for a fresh review",
      "",
      "First-time contributors: GitHub holds their first workflow run until it is approved.",
      "To let me approve these for you, set Actions to Read and write at",
      "github.com/settings/apps → your app → Permissions, then accept the update at",
      "github.com/settings/installations. Until then, approve it in the repository's",
      "Actions tab. Approving runs a new contributor's code in CI before you have read it."
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [{ text: "Repository settings", callback_data: `${CALLBACK_PREFIX}owners` }],
        [{ text: "AI provider", callback_data: `${CALLBACK_PREFIX}ai:show` }],
        [{ text: "MCP servers", callback_data: "mk:mcp:owners" }],
        [{ text: "Status", callback_data: `${CALLBACK_PREFIX}status` }],
        [{ text: "Telegram groups", callback_data: `${CALLBACK_PREFIX}groups` }]
      ]
    },
    fetcher
  });
  // Keep Telegram's native slash-command menu synchronized with the help text.
  // A stale menu is harmless, so a Telegram API failure must not hide help.
  try {
    await setTelegramCommands({ token, commands: MERGEKEEPER_BOT_COMMANDS, fetcher });
  } catch {
    // The visible help message has already been sent successfully.
  }
}

export async function sendRepositoryOwners({
  database,
  maintainerId,
  token,
  chatId,
  fetcher
}: RepositoryMenuContext): Promise<void> {
  const repositories = await listActiveRepositories(database, maintainerId);
  const view = ownersView(repositories);
  await sendTelegramMessage({ token, chatId, ...view, fetcher });
}

export async function sendMaintainerStatus({
  database,
  maintainerId,
  aiConfigured,
  agentEnabled,
  token,
  chatId,
  fetcher
}: RepositoryMenuContext & { aiConfigured: boolean; agentEnabled: boolean }): Promise<void> {
  const repositories = await listActiveRepositories(database, maintainerId);
  const mergeEnabled = repositories.filter((repository) => repository.merge_permission === 1).length;

  await sendTelegramMessage({
    token,
    chatId,
    text: [
      "MergeKeeper status",
      `Agent: ${agentEnabled ? "on — processing PRs automatically" : "off — paused, /on to resume"}`,
      `Repositories: ${repositories.length}`,
      `Auto-merge enabled: ${mergeEnabled}`,
      `AI provider: ${aiConfigured ? "configured" : "not configured"}`
    ].join("\n"),
        replyMarkup: {
          inline_keyboard: [
          [{ text: "Repository settings", callback_data: `${CALLBACK_PREFIX}owners` }],
          [{ text: "Telegram groups", callback_data: `${CALLBACK_PREFIX}groups` }]
      ]
    },
    fetcher
  });
}

export async function handleRepositoryMenuCallback({
  data,
  messageId,
  database,
  maintainerId,
  aiConfigured,
  agentEnabled,
  token,
  chatId,
  fetcher
}: RepositoryMenuContext & {
  data: string;
  messageId: number;
  aiConfigured: boolean;
  agentEnabled: boolean;
}): Promise<string> {
  const repositories = await listActiveRepositories(database, maintainerId);

  if (data === `${CALLBACK_PREFIX}owners`) {
    await editTelegramMessage({ token, chatId, messageId, ...ownersView(repositories), fetcher });
    return "repository_owners_shown";
  }

  if (data === `${CALLBACK_PREFIX}status`) {
    const mergeEnabled = repositories.filter((repository) => repository.merge_permission === 1).length;
    await editTelegramMessage({
      token,
      chatId,
      messageId,
      text: [
        "MergeKeeper status",
        `Agent: ${agentEnabled ? "on — processing PRs automatically" : "off — paused, /on to resume"}`,
        `Repositories: ${repositories.length}`,
        `Auto-merge enabled: ${mergeEnabled}`,
        `AI provider: ${aiConfigured ? "configured" : "not configured"}`
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [{ text: "Repository settings", callback_data: `${CALLBACK_PREFIX}owners` }]
        ]
      },
      fetcher
    });
    return "status";
  }

  if (data === `${CALLBACK_PREFIX}groups`) {
    return "group_settings_requested";
  }

  const ownerSelection = parseOwnerSelection(data);

  if (ownerSelection !== null) {
    const ownedRepositories = repositories.filter(
      (repository) => repository.owner.toLowerCase() === ownerSelection.owner.toLowerCase()
    );
    await editTelegramMessage({
      token,
      chatId,
      messageId,
      ...repositoriesView(ownerSelection.owner, ownedRepositories, ownerSelection.page),
      fetcher
    });
    return "repository_list_shown";
  }

  const selection = parseRepositorySelection(data);

  if (selection === null) {
    throw new TypeError("Unsupported Telegram callback data");
  }

  const repository = repositories.find((item) => item.id === selection.repositoryId);

  if (repository === undefined) {
    await editTelegramMessage({
      token,
      chatId,
      messageId,
      text: "Repository is no longer connected.",
      replyMarkup: backToOwnersMarkup(),
      fetcher
    });
    return "repository_not_connected";
  }

  if (selection.action === "show") {
    await editTelegramMessage({
      token,
      chatId,
      messageId,
      ...repositoryView(repository),
      fetcher
    });
    return "repository_settings_shown";
  }

  if (selection.action === "guidance_set") {
    await clearAiProviderSetup(database, maintainerId);
    const session = await startRepositoryGuidanceInput(database, maintainerId, repository.id);

    if (session === null) {
      throw new Error("Repository guidance session could not be started");
    }

    await editTelegramMessage({
      token,
      chatId,
      messageId,
      text: `Send the guidance for ${repository.full_name} in your next message.`,
      replyMarkup: {
        inline_keyboard: [[{
          text: "Cancel",
          callback_data: `${CALLBACK_PREFIX}r:${repository.id}:guidance_cancel`
        }]]
      },
      fetcher
    });
    return "repository_guidance_requested";
  }

  if (selection.action === "guidance_cancel") {
    await clearTelegramInputSession(database, maintainerId);
    await editTelegramMessage({
      token,
      chatId,
      messageId,
      ...repositoryView(repository),
      fetcher
    });
    return "repository_guidance_cancelled";
  }

  const config = repositoryConfig(repository);

  if (selection.action === "merge") {
    config.mergePermission = !config.mergePermission;
  } else if (selection.action === "method") {
    config.mergeMethod = config.mergeMethod === "squash" ? "merge" : "squash";
  } else if (selection.action === "strictness") {
    config.reviewStrictness = config.reviewStrictness === "standard" ? "strict" : "standard";
  } else if (selection.action === "depbot") {
    config.dependencyBotAuto = !config.dependencyBotAuto;
  } else {
    config.customGuidance = null;
    await clearTelegramInputSession(database, maintainerId);
  }

  const updated = await updateRepositoryConfig(
    database,
    maintainerId,
    repository.github_repository_id,
    config
  );

  if (updated === null || updated.active !== 1) {
    throw new Error("Repository was not available after configuration update");
  }

  await editTelegramMessage({
    token,
    chatId,
    messageId,
    ...repositoryView(updated),
    fetcher
  });
  return "repository_settings_updated";
}

function ownersView(repositories: RepositoryRow[]): {
  text: string;
  replyMarkup: TelegramReplyMarkup;
} {
  const owners = [...new Set(repositories.map((repository) => repository.owner))].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" })
  );

  if (owners.length === 0) {
    return {
      text: "No connected repositories. Use /connect to link a GitHub installation.",
      replyMarkup: { inline_keyboard: [] }
    };
  }

  return {
    text: "Choose a GitHub account or organization.",
    replyMarkup: {
      inline_keyboard: owners.map((owner) => [{
        text: owner,
        callback_data: `${CALLBACK_PREFIX}o:${owner}:0`
      }])
    }
  };
}

function repositoriesView(
  owner: string,
  repositories: RepositoryRow[],
  requestedPage: number
): { text: string; replyMarkup: TelegramReplyMarkup } {
  if (repositories.length === 0) {
    return {
      text: `No connected repositories for ${owner}.`,
      replyMarkup: backToOwnersMarkup()
    };
  }

  const pageCount = Math.ceil(repositories.length / REPOSITORIES_PER_PAGE);
  const page = Math.min(requestedPage, pageCount - 1);
  const start = page * REPOSITORIES_PER_PAGE;
  const rows = repositories.slice(start, start + REPOSITORIES_PER_PAGE).map((repository) => [{
    text: repository.name,
    callback_data: `${CALLBACK_PREFIX}r:${repository.id}:show`
  }]);
  const pagination = [];

  if (page > 0) {
    pagination.push({ text: "Previous", callback_data: `${CALLBACK_PREFIX}o:${owner}:${page - 1}` });
  }

  if (page + 1 < pageCount) {
    pagination.push({ text: "Next", callback_data: `${CALLBACK_PREFIX}o:${owner}:${page + 1}` });
  }

  if (pagination.length > 0) {
    rows.push(pagination);
  }

  rows.push([{ text: "Back", callback_data: `${CALLBACK_PREFIX}owners` }]);

  return {
    text: `${owner} repositories - page ${page + 1} of ${pageCount}`,
    replyMarkup: { inline_keyboard: rows }
  };
}

function repositoryView(repository: RepositoryRow): {
  text: string;
  replyMarkup: TelegramReplyMarkup;
} {
  const guidance = repository.custom_guidance ?? "none";
  if (usesOssPolicy(repository.owner)) {
    return {
      text: [repository.full_name, "Strict review only • Manual approvals and merges", "Guidance: " + guidance].join("\n"),
      replyMarkup: { inline_keyboard: [
        [
          { text: "Set guidance", callback_data: CALLBACK_PREFIX + "r:" + repository.id + ":guidance_set" },
          { text: "Clear guidance", callback_data: CALLBACK_PREFIX + "r:" + repository.id + ":guidance_clear" }
        ],
        [{ text: "Back", callback_data: CALLBACK_PREFIX + "o:" + repository.owner + ":0" }]
      ] }
    };
  }
  return {
    text: [
      `Repository settings - ${repository.full_name}`,
      `Merge: ${repository.merge_permission === 1 ? "on" : "off"}`,
      `Method: ${repository.merge_method}`,
      `Strictness: ${repository.review_strictness ?? "standard"}`,
      `Dependency PRs: ${repository.dependency_bot_auto === 1 ? "auto-merge on green CI" : "ask me"}`,
      `Guidance: ${guidance}`
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [{
          text: `Merge: ${repository.merge_permission === 1 ? "On" : "Off"}`,
          callback_data: `${CALLBACK_PREFIX}r:${repository.id}:merge`
        }],
        [{
          text: `Method: ${capitalize(repository.merge_method)}`,
          callback_data: `${CALLBACK_PREFIX}r:${repository.id}:method`
        }],
        [{
          text: `Strictness: ${capitalize(repository.review_strictness ?? "standard")}`,
          callback_data: `${CALLBACK_PREFIX}r:${repository.id}:strictness`
        }],
        [{
          text: `Dependency PRs: ${repository.dependency_bot_auto === 1 ? "Auto" : "Ask"}`,
          callback_data: `${CALLBACK_PREFIX}r:${repository.id}:depbot`
        }],
        [
          { text: "Set guidance", callback_data: `${CALLBACK_PREFIX}r:${repository.id}:guidance_set` },
          { text: "Clear guidance", callback_data: `${CALLBACK_PREFIX}r:${repository.id}:guidance_clear` }
        ],
        [{ text: "Back", callback_data: `${CALLBACK_PREFIX}o:${repository.owner}:0` }]
      ]
    }
  };
}

function repositoryConfig(repository: RepositoryRow) {
  return {
    mergePermission: repository.merge_permission === 1,
    mergeMethod: repository.merge_method,
    reviewStrictness: repository.review_strictness ?? "standard",
    customGuidance: repository.custom_guidance,
    dependencyBotAuto: repository.dependency_bot_auto === 1
  };
}

function backToOwnersMarkup(): TelegramReplyMarkup {
  return {
    inline_keyboard: [[{ text: "Back", callback_data: `${CALLBACK_PREFIX}owners` }]]
  };
}

function parseOwnerSelection(data: string): { owner: string; page: number } | null {
  const match = /^mk:o:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})):(\d{1,5})$/.exec(data);

  if (match === null) {
    return null;
  }

  return { owner: match[1], page: Number.parseInt(match[2], 10) };
}

function parseRepositorySelection(data: string): {
  repositoryId: number;
  action: RepositoryMenuAction;
} | null {
  const match = /^mk:r:(\d{1,15}):(show|merge|method|strictness|depbot|guidance_set|guidance_clear|guidance_cancel)$/.exec(data);

  if (match === null) {
    return null;
  }

  const repositoryId = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(repositoryId) && repositoryId > 0
    ? { repositoryId, action: match[2] as RepositoryMenuAction }
    : null;
}

function capitalize(value: string): string {
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

interface TelegramMessageContext {
  token: string;
  chatId: number;
  fetcher?: typeof fetch;
}

interface RepositoryMenuContext extends TelegramMessageContext {
  database: D1Database;
  maintainerId: number;
}
