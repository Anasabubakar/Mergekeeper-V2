export interface PullRequestReviewOriginRow {
  maintainer_id: number;
  repo_id: number;
  pr_number: number;
  telegram_chat_id: number;
  telegram_chat_type: "group" | "supergroup";
  requested_by_telegram_user_id: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * Remembers that a Telegram group asked for this PR's review. Later async outcomes (CI
 * finishing, a merge succeeding or being blocked, an escalation being resolved) look this
 * up so the group that asked hears the answer instead of only the maintainer's DM.
 *
 * The newest request wins: a group re-asking for the same PR takes over the channel.
 */
export async function recordPullRequestGroupOrigin(
  database: D1Database,
  input: {
    maintainerId: number;
    repoId: number;
    pullRequestNumber: number;
    telegramChatId: number;
    telegramChatType: "group" | "supergroup";
    requestedByTelegramUserId?: number | null;
  }
): Promise<void> {
  assertPositive(input.maintainerId, "Maintainer ID");
  assertPositive(input.repoId, "Repository ID");
  assertPositive(input.pullRequestNumber, "Pull request number");
  assertChatId(input.telegramChatId);

  await database
    .prepare(
      `INSERT INTO pr_review_origins (
         maintainer_id, repo_id, pr_number, telegram_chat_id, telegram_chat_type, requested_by_telegram_user_id
       )
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, pr_number) DO UPDATE SET
         maintainer_id = excluded.maintainer_id,
         telegram_chat_id = excluded.telegram_chat_id,
         telegram_chat_type = excluded.telegram_chat_type,
         requested_by_telegram_user_id = excluded.requested_by_telegram_user_id,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(
      input.maintainerId,
      input.repoId,
      input.pullRequestNumber,
      input.telegramChatId,
      input.telegramChatType,
      input.requestedByTelegramUserId ?? null
    )
    .run();
}

export async function findPullRequestGroupOrigin(
  database: D1Database,
  repoId: number,
  pullRequestNumber: number
): Promise<PullRequestReviewOriginRow | null> {
  assertPositive(repoId, "Repository ID");
  assertPositive(pullRequestNumber, "Pull request number");

  return database
    .prepare(
      `SELECT maintainer_id, repo_id, pr_number, telegram_chat_id, telegram_chat_type,
              requested_by_telegram_user_id, created_at, updated_at
       FROM pr_review_origins
       WHERE repo_id = ? AND pr_number = ?`
    )
    .bind(repoId, pullRequestNumber)
    .first<PullRequestReviewOriginRow>();
}

/** Drops origins for PRs that finished long ago so the table does not grow without bound. */
export async function deleteStalePullRequestGroupOrigins(
  database: D1Database,
  olderThan: Date
): Promise<number> {
  if (Number.isNaN(olderThan.getTime())) throw new TypeError("Date must be valid");
  const result = await database
    .prepare("DELETE FROM pr_review_origins WHERE updated_at < ?")
    .bind(olderThan.toISOString())
    .run();
  return result.meta.changes;
}

function assertPositive(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(label + " must be positive");
}

function assertChatId(value: number): void {
  if (!Number.isSafeInteger(value) || value === 0) throw new TypeError("Telegram chat ID must be a non-zero integer");
}
