import { findMaintainerByTelegramUserId } from "../db/onboarding.ts";
import { findPullRequestEventByNumber, findRepositoryByFullName } from "../db/operations.ts";
import { recordPullRequestGroupOrigin } from "../db/pr-review-origins.ts";
import { findEnabledTelegramGroupReview, getTelegramGroupReview, setTelegramGroupReviewEnabled } from "../db/telegram-group-reviews.ts";
import { claimTelegramGroup, getTelegramGroup, listTelegramGroupsForMaintainer, upsertTelegramGroup, type TelegramGroupRow } from "../db/telegram-groups.ts";
import { reviewPullRequestOnDemand } from "../github/webhook.ts";
import { listAiProviders } from "../db/ai-provider.ts";
import { composeGroupVerdictWithFallback } from "../review/ai-fallback.ts";
import { formatTelegramPrVerdict } from "../messages/templates.ts";
import { editTelegramMessage, sendTelegramMessage, sendTelegramTypingAction, type TelegramReplyMarkup } from "./bot-api.ts";

export function parseGroupReviewPrUrl(text: string): { repository: string; pullRequestNumber: number } | null {
  return parseGroupReviewPrUrls(text)[0] ?? null;
}

export function parseGroupReviewPrUrls(text: string): Array<{ repository: string; pullRequestNumber: number }> {
  const results: Array<{ repository: string; pullRequestNumber: number }> = [];
  const seen = new Set<string>();
  const pattern = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:[/?#][^\s]*)?/gi;
  for (const match of text.matchAll(pattern)) {
    const pullRequestNumber = Number.parseInt(match[2], 10);
    const key = match[1].toLowerCase() + "#" + pullRequestNumber;
    if (Number.isSafeInteger(pullRequestNumber) && !seen.has(key)) {
      seen.add(key);
      results.push({ repository: match[1], pullRequestNumber });
    }
  }
  return results;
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
  await upsertTelegramGroup(database, { chatId: command.chatId, chatType: "supergroup", maintainerId });
  await claimTelegramGroup(database, maintainerId, command.chatId);
  await requireTelegramGroupOwnership(database, maintainerId, command.chatId);
  await setTelegramGroupReviewEnabled(database, maintainerId, command.chatId, command.enabled);
  await sendTelegramMessage({ token, chatId, text: `Group reviews ${command.enabled ? "enabled" : "disabled"} for chat ${command.chatId}.`, fetcher: telegramFetcher });
  return "group_review_configured";
}

export async function sendTelegramGroupSettings({ database, maintainerId, chatId, token, telegramFetcher }: { database: D1Database; maintainerId: number; chatId: number; token: string; telegramFetcher?: typeof fetch }): Promise<"group_settings_shown"> {
  const groups = await listTelegramGroupsForMaintainer(database, maintainerId);
  await sendTelegramMessage({ token, chatId, text: groups.length === 0 ? "No Telegram groups are registered yet. Add MergeKeeper to a group, then send /mergekeeper group-reviews on there." : formatGroupSettings(groups), replyMarkup: groupSettingsMarkup(groups), fetcher: telegramFetcher });
  return "group_settings_shown";
}

export async function registerTelegramGroupMembership({ database, chatId, title, username, chatType, maintainerId, active }: { database: D1Database; chatId: number; title?: string | null; username?: string | null; chatType: "group" | "supergroup"; maintainerId?: number | null; active: boolean }): Promise<void> {
  await upsertTelegramGroup(database, { chatId, title, username, chatType, maintainerId, active });
  if (maintainerId !== null && maintainerId !== undefined && active) {
    await claimTelegramGroup(database, maintainerId, chatId);
  }
}

export async function handleTelegramGroupSettingsCallback({ data, database, maintainerId, chatId, messageId, token, telegramFetcher }: { data: string; database: D1Database; maintainerId: number; chatId: number; messageId: number; token: string; telegramFetcher?: typeof fetch }): Promise<"group_settings_updated" | null> {
  const match = /^mk:g:(-?[1-9][0-9]*):toggle$/.exec(data);
  if (match === null) return null;
  const groupChatId = Number.parseInt(match[1], 10);
  await requireTelegramGroupOwnership(database, maintainerId, groupChatId);
  const current = await getTelegramGroupReview(database, maintainerId, groupChatId);
  const enabled = current === null ? true : current.enabled !== 1;
  await setTelegramGroupReviewEnabled(database, maintainerId, groupChatId, enabled, current?.group_title ?? null);
  await claimTelegramGroup(database, maintainerId, groupChatId);
  const groups = await listTelegramGroupsForMaintainer(database, maintainerId);
  await editTelegramMessage({ token, chatId, messageId, text: formatGroupSettings(groups), replyMarkup: groupSettingsMarkup(groups), fetcher: telegramFetcher });
  return "group_settings_updated";
}

export function isGroupReviewMention(text: string, entities: unknown, botUsername: string): boolean {
  const entityMention = Array.isArray(entities) && entities.some((entity) => {
    if (!isRecord(entity) || !Number.isSafeInteger(entity.offset) || !Number.isSafeInteger(entity.length)) return false;
    if (entity.type === "text_mention") {
      const user = isRecord(entity.user) ? entity.user : null;
      return typeof user?.username === "string" && user.username.toLowerCase() === botUsername.replace(/^@/, "").toLowerCase();
    }
    if (entity.type !== "mention") return false;
    const mention = text.slice(entity.offset as number, (entity.offset as number) + (entity.length as number));
    return mention.slice(1).toLowerCase() === botUsername.replace(/^@/, "").toLowerCase();
  });
  if (entityMention) return true;
  const username = botUsername.replace(/^@/, "");
  return new RegExp(`(?:^|\\s)@${escapeRegExp(username)}(?=\\s|$|[.,:;!?])`, "i").test(text);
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
  telegramFetcher,
  groupTitle,
  groupUsername,
  chatType,
  waitUntil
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
  groupTitle?: string | null;
  groupUsername?: string | null;
  chatType: "group" | "supergroup";
  waitUntil?: (promise: Promise<void>) => void;
}): Promise<"group_review_ignored" | "group_review_completed" | "group_review_configured"> {
  await upsertTelegramGroup(database, { chatId, title: groupTitle, username: groupUsername, chatType });
  if (text === null || senderId === null) return "group_review_ignored";
  const groupControl = parseGroupReviewControl(text);
  if (groupControl !== null) {
    const maintainer = await findMaintainerByTelegramUserId(database, senderId);
    if (maintainer === null) return "group_review_ignored";
    await claimTelegramGroup(database, maintainer.id, chatId);
    await requireTelegramGroupOwnership(database, maintainer.id, chatId);
    await setTelegramGroupReviewEnabled(database, maintainer.id, chatId, groupControl.enabled, groupTitle);
    if (messageId === null) return "group_review_configured";
    await sendGroupMessage({ token, chatId, text: `Group reviews ${groupControl.enabled ? "enabled" : "disabled"}.`, replyToMessageId: messageId, fetcher: telegramFetcher, waitUntil });
    return "group_review_configured";
  }
  const mentioned = isGroupReviewMention(text, entities, botUsername);
  if (!mentioned) return "group_review_ignored";
  const parsed = parseGroupReviewPrUrls(text);
  const cleaned = text.replace(/https?:\/\/github\.com\/[^\s]+/gi, "").replace(new RegExp(`@${escapeRegExp(botUsername.replace(/^@/, ""))}`, "ig"), "").trim();
  console.log(JSON.stringify({ log: "telegram_group_review_trigger_check", chatId, messageId, mentioned, parsedCount: parsed.length, cleanedLength: cleaned.length }));
  if (parsed.length === 0 || cleaned.length > 0 || parsed.length > 20) {
    if (messageId !== null) await sendGroupMessage({ token, chatId, text: "Call me with one or more GitHub PR links only, for example: @MergeKeeperBot https://github.com/owner/repo/pull/123", replyToMessageId: messageId, fetcher: telegramFetcher, waitUntil });
    return "group_review_completed";
  }
  const setting = await findEnabledTelegramGroupReview(database, chatId);
  if (setting === null) {
    if (messageId !== null) await sendGroupMessage({ token, chatId, text: "Group review is disabled here. A maintainer must enable it with /mergekeeper_on.", replyToMessageId: messageId, fetcher: telegramFetcher, waitUntil });
    return "group_review_completed";
  }
  if (messageId === null) return "group_review_ignored";
  console.log(JSON.stringify({ log: "telegram_group_review_started", chatId, messageId, maintainerId: setting.maintainer_id, prs: parsed }));
  await sendTelegramTypingAction({ token, chatId, fetcher: telegramFetcher }).catch(() => undefined);
  await sendGroupMessage({ token, chatId, text: `Review started for ${parsed.length} PR${parsed.length === 1 ? "" : "s"}.`, replyToMessageId: messageId, fetcher: telegramFetcher, waitUntil });
  const heartbeat = setInterval(() => { void sendTelegramTypingAction({ token, chatId, fetcher: telegramFetcher }).catch(() => undefined); }, 4000);
  const process = (async () => {
    try {
      const verdicts: string[] = [];
      for (const item of parsed) verdicts.push(await reviewOneGroupPullRequest({ database, env, settingMaintainerId: setting.maintainer_id, repositoryReference: item.repository, pullRequestNumber: item.pullRequestNumber, chatId, chatType, senderId, messageId, githubFetcher, aiFetcher, telegramFetcher }));
      await sendGroupMessage({ token, chatId, text: verdicts.join("\n\n"), replyToMessageId: messageId, fetcher: telegramFetcher, waitUntil });
    } catch (error) {
      console.error(JSON.stringify({ log: "telegram_group_review_failed", chatId, messageId, message: error instanceof Error ? error.message : "unknown_error" }));
      await sendGroupMessage({ token, chatId, text: "The review could not be started. Check the PR and Worker logs.", replyToMessageId: messageId, fetcher: telegramFetcher, waitUntil }).catch(() => undefined);
    } finally {
      clearInterval(heartbeat);
    }
  })();
  if (waitUntil !== undefined) {
    waitUntil(process);
    return "group_review_completed";
  }
  await process;
  return "group_review_completed";
}

async function sendGroupMessage({ token, chatId, text, replyToMessageId, fetcher, waitUntil }: { token: string; chatId: number; text: string; replyToMessageId?: number; fetcher?: typeof fetch; waitUntil?: (promise: Promise<void>) => void }): Promise<void> {
  await sendTelegramMessage({ token, chatId, text, replyToMessageId, fetcher });
}

async function reviewOneGroupPullRequest({ database, env, settingMaintainerId, repositoryReference, pullRequestNumber, chatId, chatType, senderId, githubFetcher, aiFetcher, telegramFetcher }: { database: D1Database; env: Pick<Env, "DB" | "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY" | "GITHUB_WEBHOOK_SECRET" | "AI_CONFIG_ENCRYPTION_KEY" | "TELEGRAM_BOT_TOKEN">; settingMaintainerId: number; repositoryReference: string; pullRequestNumber: number; chatId: number; chatType: "group" | "supergroup"; senderId: number | null; messageId: number; githubFetcher?: typeof fetch; aiFetcher?: typeof fetch; telegramFetcher?: typeof fetch }): Promise<string> {
  const repository = await findRepositoryByFullName(database, settingMaintainerId, repositoryReference);
  if (repository === null || repository.active !== 1) return formatTelegramPrVerdict({ repository: repositoryReference, pullRequestNumber, status: "review_failed", verdict: "Repository is not connected." });
  // Record the asking group before the review runs, so any escalation the review itself
  // raises already knows where to report back to.
  await recordPullRequestGroupOrigin(database, { maintainerId: settingMaintainerId, repoId: repository.id, pullRequestNumber, telegramChatId: chatId, telegramChatType: chatType, requestedByTelegramUserId: senderId }).catch((error: unknown) => {
    console.error(JSON.stringify({ log: "pr_review_origin_write_failed", repositoryId: repository.id, pullRequestNumber, message: error instanceof Error ? error.message : "unknown_error" }));
  });
  try {
    await reviewPullRequestOnDemand({ env, repository: { owner: repository.owner, name: repository.name, fullName: repository.full_name, repositoryId: repository.github_repository_id, installationId: repository.github_installation_id }, pullRequestNumber, delivery: `telegram-group:${repository.id}:${pullRequestNumber}:${Date.now()}`, githubFetcher, aiFetcher, telegramFetcher });
    const event = await findPullRequestEventByNumber(database, settingMaintainerId, repository.id, pullRequestNumber);
    const reviewSummary = event?.review_summary ?? "The review did not produce a result.";
    const waitingVerdict = formatWaitingForMaintainerVerdict(repository.full_name, pullRequestNumber, event?.status ?? null);
    if (waitingVerdict !== null) return formatTelegramPrVerdict({ repository: repository.full_name, pullRequestNumber, status: event?.status ?? null, verdict: waitingVerdict });
    const providers = env.AI_CONFIG_ENCRYPTION_KEY === undefined ? [] : await listAiProviders(database, settingMaintainerId, env.AI_CONFIG_ENCRYPTION_KEY);
    const verdict = providers.length === 0 ? reviewSummary : await composeGroupVerdictWithFallback({ providers, repository: repository.full_name, pullRequestNumber, status: event?.status ?? "review_failed", reviewSummary, fetcher: aiFetcher });
    return formatTelegramPrVerdict({ repository: repository.full_name, pullRequestNumber, status: event?.status ?? null, verdict });
  } catch (error) {
    console.error(JSON.stringify({ log: "telegram_group_review_failed", repository: repository.full_name, pullRequestNumber, message: error instanceof Error ? error.message : "unknown_error" }));
    return formatTelegramPrVerdict({ repository: repository.full_name, pullRequestNumber, status: "review_failed", verdict: "Review could not be completed; check the PR comments." });
  }
}

export function formatWaitingForMaintainerVerdict(repository: string, pullRequestNumber: number, status: string | null): string | null {
  if (status === "missing_linked_issue") {
    return "No linked issue was found. The PR remains open and is waiting for the maintainer's decision.";
  }
  if (status === "multiple_linked_issues" || status === "linked_issue_unresolved") {
    return "The issue scope is ambiguous. The PR remains open and is waiting for the maintainer's decision.";
  }
  return null;
}

function formatGroupSettings(groups: TelegramGroupRow[]): string {
  return ["Telegram group settings", ...groups.map((group) => `${group.title ?? group.username ?? group.telegram_chat_id} (${group.telegram_chat_id}) — reviews ${group.enabled === 1 ? "on" : "off"}`)].join("\n");
}

function groupSettingsMarkup(groups: TelegramGroupRow[]): TelegramReplyMarkup {
  return { inline_keyboard: groups.map((group) => [{ text: `${group.enabled === 1 ? "Disable" : "Enable"} ${group.title ?? group.telegram_chat_id}`, callback_data: `mk:g:${group.telegram_chat_id}:toggle` }]) };
}

async function requireTelegramGroupOwnership(database: D1Database, maintainerId: number, chatId: number): Promise<void> {
  const group = await getTelegramGroup(database, chatId);
  if (group?.maintainer_id !== maintainerId) throw new TypeError("Telegram group belongs to another maintainer");
}

export function parseGroupReviewControl(text: string): { enabled: boolean } | null {
  const short = /^\/mergekeeper[-_](on|off)(?:@[A-Za-z0-9_]{1,32})?$/i.exec(text.trim());
  if (short !== null) return { enabled: short[1].toLowerCase() === "on" };
  const match = /^\/mergekeeper(?:@[A-Za-z0-9_]{1,32})?\s+group-reviews\s+(on|off|enable|disable)$/i.exec(text.trim());
  if (match === null) return null;
  return { enabled: match[1].toLowerCase() === "on" || match[1].toLowerCase() === "enable" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
