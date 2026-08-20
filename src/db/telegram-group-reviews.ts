export interface TelegramGroupReviewRow {
  maintainer_id: number;
  telegram_chat_id: number;
  enabled: number;
  group_title?: string | null;
  created_at: string;
  updated_at: string;
}

export async function findEnabledTelegramGroupReview(
  database: D1Database,
  telegramChatId: number
): Promise<TelegramGroupReviewRow | null> {
  assertChatId(telegramChatId);
  return database
    .prepare(
      `SELECT maintainer_id, telegram_chat_id, enabled, group_title, created_at, updated_at
       FROM telegram_group_reviews
       WHERE telegram_chat_id = ? AND enabled = 1`
    )
    .bind(telegramChatId)
    .first<TelegramGroupReviewRow>();
}

export async function getTelegramGroupReview(
  database: D1Database,
  maintainerId: number,
  telegramChatId: number
): Promise<TelegramGroupReviewRow | null> {
  assertPositive(maintainerId, "Maintainer ID");
  assertChatId(telegramChatId);
  return database
    .prepare(
      `SELECT maintainer_id, telegram_chat_id, enabled, group_title, created_at, updated_at
       FROM telegram_group_reviews
       WHERE maintainer_id = ? AND telegram_chat_id = ?`
    )
    .bind(maintainerId, telegramChatId)
    .first<TelegramGroupReviewRow>();
}

export async function setTelegramGroupReviewEnabled(
  database: D1Database,
  maintainerId: number,
  telegramChatId: number,
  enabled: boolean,
  groupTitle?: string | null
): Promise<void> {
  assertPositive(maintainerId, "Maintainer ID");
  assertChatId(telegramChatId);
  await database
    .prepare(
      `INSERT INTO telegram_group_reviews (maintainer_id, telegram_chat_id, enabled, group_title)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (maintainer_id, telegram_chat_id) DO UPDATE SET
         enabled = excluded.enabled,
         group_title = COALESCE(excluded.group_title, telegram_group_reviews.group_title),
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, telegramChatId, enabled ? 1 : 0, groupTitle ?? null)
    .run();
}

function assertPositive(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(label + " must be positive");
}

function assertChatId(value: number): void {
  if (!Number.isSafeInteger(value) || value === 0) throw new TypeError("Telegram chat ID must be a non-zero integer");
}
