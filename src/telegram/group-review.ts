import { findMaintainerByTelegramUserId } from "../db/onboarding.ts";
import { findPullRequestEventByNumber, findRepositoryByFullName } from "../db/operations.ts";
import { findEnabledTelegramGroupReview, setTelegramGroupReviewEnabled } from "../db/telegram-group-reviews.ts";
import { reviewPullRequestOnDemand } from "../github/webhook.ts";
import { loadAiProviderConfig } from "../db/ai-provider.ts";
import { composeGroupVerdict } from "../review/llm-review.ts";
import { sendTelegramMessage } from "./bot-api.ts";

export function parseGroupReviewPrUrl(text: string): { repository: string; pullRequestNumber: number } | null {
  const match = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:[/?#][^\s]*)?/i.exec(text);
  if (match === null) return null;
  const pullRequestNumber = Number.parseInt(match[2], 10);
  return Number.isSafeInteger(pullRequestNumber) ? { repository: match[1], pullRequestNumber } : null;
}

export function parsePrivateGroupReviewCommand(text: string | null): { enabled: boolean; chatId: number } | null {
  if (text === null) return null;
  const match = /^\/group_reviews(?:@[A-Za-z0-9_]{1,32})?\s+(enable|disable|on|off)\s+(-?[1-9][0-9]*)$/i.exec(text.trim());
  if (match === null) return null;
  const chatId = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(chatId) || chatId === 0) return null;
  return { enabled: match[1].toLowerCase() === "enable" || match[1].toLowerCase() === "on", chatId };
}

export async function handlePrivateGroupReviewCommand({ database, maintainerId, chatId, command, token, telegramFetcher }: { database: D1Database; maintainerId: number; chatId: number; command: { enabled: boolean; chatId: number }; token: string; telegramFetcher?: typeof fetch }): Promise<"group_review_configured"> {
  await setTelegramGroupReviewEnabled(database, maintainerId, command.chatId, command.enabled);
  await sendTelegramMessage({ token, chatId, text: `Group reviews ${command.enabled ? "enabled" : "disabled"} for chat ${command.chatId}.`, fetcher: telegramFetcher });
  return "group_review_configured";
}

export function isGroupReviewMention(text: string, entities: unknown, botUsername: string): boolean {
  if (!Array.isArray(entities)) return false;
  return entities.some((entity) => {
    if (!isRecord(entity) || entity.type !== "mention" || !Number.isSafeInteger(entity.offset) || !Number.isSafeInteger(entity.length)) return false;
    const mention = text.slice(entity.offset as number, (entity.offset as number) + (entity.length as number));
    return mention.slice(1).toLowerCase() === botUsername.replace(/^@/, "").toLowerCase();
  });
}

export async function handleGroupTelegramMessage({
  database,
  env,
  chatId,
  messageId,
  senderId,
  text,
  entities,
  botUsername,
  token,
  githubFetcher,
  aiFetcher,
  telegramFetcher
}: {
  database: D1Database;
  env: Pick<Env, "DB" | "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY" | "GITHUB_WEBHOOK_SECRET" | "AI_CONFIG_ENCRYPTION_KEY" | "TELEGRAM_BOT_TOKEN">;
  chatId: number;
  messageId: number | null;
  senderId: number | null;
  text: string | null;
  entities: unknown;
  botUsername: string;
  token: string;
  githubFetcher?: typeof fetch;
  aiFetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
}): Promise<"group_review_ignored" | "group_review_completed" | "group_review_configured"> {
  if (text === null || messageId === null || senderId === null) return "group_review_ignored";
  const groupControl = parseGroupReviewControl(text);
  if (groupControl !== null) {
    const maintainer = await findMaintainerByTelegramUserId(database, senderId);
    if (maintainer === null) return "group_review_ignored";
    await setTelegramGroupReviewEnabled(database, maintainer.id, chatId, groupControl.enabled);
    await sendTelegramMessage({ token, chatId, text: `Group reviews ${groupControl.enabled ? "enabled" : "disabled"}.`, replyToMessageId: messageId, fetcher: telegramFetcher });
    return "group_review_configured";
  }
  const setting = await findEnabledTelegramGroupReview(database, chatId);
  if (setting === null || !isGroupReviewMention(text, entities, botUsername)) return "group_review_ignored";
  const parsed = parseGroupReviewPrUrl(text);
  if (parsed === null) return "group_review_ignored";
  const repository = await findRepositoryByFullName(database, setting.maintainer_id, parsed.repository);
  if (repository === null || repository.active !== 1) return "group_review_ignored";
  try {
    await reviewPullRequestOnDemand({
      env,
      repository: { owner: repository.owner, name: repository.name, fullName: repository.full_name, repositoryId: repository.github_repository_id, installationId: repository.github_installation_id },
      pullRequestNumber: parsed.pullRequestNumber,
      delivery: `telegram-group:${chatId}:${messageId}`,
      githubFetcher,
      aiFetcher,
      telegramFetcher
    });
    const event = await findPullRequestEventByNumber(database, setting.maintainer_id, repository.id, parsed.pullRequestNumber);
    const reviewSummary = event?.review_summary ?? "The review did not produce a result.";
    const provider = env.AI_CONFIG_ENCRYPTION_KEY === undefined ? null : await loadAiProviderConfig(database, setting.maintainer_id, env.AI_CONFIG_ENCRYPTION_KEY);
    const verdict = provider === null
      ? reviewSummary
      : await composeGroupVerdict({ provider, repository: repository.full_name, pullRequestNumber: parsed.pullRequestNumber, status: event?.status ?? "review_failed", reviewSummary, fetcher: aiFetcher });
    await sendTelegramMessage({ token, chatId, text: verdict, replyToMessageId: messageId, fetcher: telegramFetcher });
  } catch (error) {
    console.error(JSON.stringify({ log: "telegram_group_review_failed", chatId, repository: repository.full_name, pullRequestNumber: parsed.pullRequestNumber, message: error instanceof Error ? error.message : "unknown_error" }));
    await sendTelegramMessage({ token, chatId, text: "I could not complete the review. Check the PR comments and maintainer Telegram status.", replyToMessageId: messageId, fetcher: telegramFetcher });
  }
  return "group_review_completed";
}

function parseGroupReviewControl(text: string): { enabled: boolean } | null {
  const match = /^\/mergekeeper(?:@[A-Za-z0-9_]{1,32})?\s+group-reviews\s+(on|off|enable|disable)$/i.exec(text.trim());
  if (match === null) return null;
  return { enabled: match[1].toLowerCase() === "on" || match[1].toLowerCase() === "enable" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
