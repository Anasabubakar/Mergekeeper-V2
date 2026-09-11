import { findPullRequestGroupOrigin } from "../db/pr-review-origins.ts";
import { sendTelegramMessage } from "./bot-api.ts";

/**
 * Sends a PR notification to the maintainer, and also back to the Telegram group that asked
 * for the review when one is on record.
 *
 * Group reviews used to be a one-way trip: the group heard "review started" and, when the
 * PR needed a maintainer decision, never heard how it ended. The maintainer DM stays the
 * authoritative channel, so a failure to reach the group is logged rather than thrown - a
 * group that was deleted or that kicked the bot must not break the merge pipeline.
 */
export async function sendPullRequestNotification({
  database,
  token,
  maintainerTelegramUserId,
  repoId,
  pullRequestNumber,
  text,
  telegramFetcher
}: {
  database: D1Database;
  token: string;
  maintainerTelegramUserId: number;
  repoId: number;
  pullRequestNumber: number;
  text: string;
  telegramFetcher?: typeof fetch;
}): Promise<void> {
  await sendTelegramMessage({ token, chatId: maintainerTelegramUserId, text, fetcher: telegramFetcher });

  const origin = await findPullRequestGroupOrigin(database, repoId, pullRequestNumber).catch((error: unknown) => {
    console.error(
      JSON.stringify({
        log: "pr_review_origin_lookup_failed",
        repoId,
        pullRequestNumber,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );
    return null;
  });

  if (origin === null || origin.telegram_chat_id === maintainerTelegramUserId) {
    return;
  }

  await sendTelegramMessage({ token, chatId: origin.telegram_chat_id, text, fetcher: telegramFetcher }).catch(
    (error: unknown) => {
      console.error(
        JSON.stringify({
          log: "pr_group_notification_failed",
          repoId,
          pullRequestNumber,
          chatId: origin.telegram_chat_id,
          message: error instanceof Error ? error.message : "unknown_error"
        })
      );
    }
  );
}
