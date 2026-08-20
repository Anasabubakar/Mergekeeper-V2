export interface TelegramGroupRow {
  telegram_chat_id: number;
  title: string | null;
  username: string | null;
  chat_type: "group" | "supergroup";
  maintainer_id: number | null;
  active: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export async function upsertTelegramGroup(
  database: D1Database,
  input: { chatId: number; title?: string | null; username?: string | null; chatType: "group" | "supergroup"; maintainerId?: number | null; active?: boolean }
): Promise<void> {
  assertChatId(input.chatId);
  if (input.maintainerId !== undefined && input.maintainerId !== null) assertPositive(input.maintainerId, "Maintainer ID");
  await database.prepare(
    `INSERT INTO telegram_groups (telegram_chat_id, title, username, chat_type, maintainer_id, active)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (telegram_chat_id) DO UPDATE SET
       title = COALESCE(excluded.title, telegram_groups.title),
       username = COALESCE(excluded.username, telegram_groups.username),
       chat_type = excluded.chat_type,
       maintainer_id = COALESCE(telegram_groups.maintainer_id, excluded.maintainer_id),
       active = excluded.active,
       updated_at = CURRENT_TIMESTAMP`
  ).bind(input.chatId, input.title ?? null, input.username ?? null, input.chatType, input.maintainerId ?? null, input.active === false ? 0 : 1).run();
}

export async function claimTelegramGroup(database: D1Database, maintainerId: number, chatId: number): Promise<void> {
  assertPositive(maintainerId, "Maintainer ID");
  assertChatId(chatId);
  await database.prepare(
    `UPDATE telegram_groups SET maintainer_id = ?, updated_at = CURRENT_TIMESTAMP
     WHERE telegram_chat_id = ? AND (maintainer_id IS NULL OR maintainer_id = ?)`
  ).bind(maintainerId, chatId, maintainerId).run();
}

export async function getTelegramGroup(database: D1Database, chatId: number): Promise<TelegramGroupRow | null> {
  assertChatId(chatId);
  return database.prepare(
    `SELECT g.telegram_chat_id, g.title, g.username, g.chat_type, g.maintainer_id, g.active,
            COALESCE(s.enabled, 0) AS enabled, g.created_at, g.updated_at
     FROM telegram_groups g
     LEFT JOIN telegram_group_reviews s ON s.telegram_chat_id = g.telegram_chat_id
     WHERE g.telegram_chat_id = ?`
  ).bind(chatId).first<TelegramGroupRow>();
}

export async function listTelegramGroupsForMaintainer(database: D1Database, maintainerId: number): Promise<TelegramGroupRow[]> {
  assertPositive(maintainerId, "Maintainer ID");
  const result = await database.prepare(
    `SELECT g.telegram_chat_id, g.title, g.username, g.chat_type, g.maintainer_id, g.active,
            COALESCE(s.enabled, 0) AS enabled, g.created_at, g.updated_at
     FROM telegram_groups g
     LEFT JOIN telegram_group_reviews s
       ON s.telegram_chat_id = g.telegram_chat_id AND s.maintainer_id = ?
     WHERE g.maintainer_id = ? AND g.active = 1
     ORDER BY COALESCE(g.title, g.username, CAST(g.telegram_chat_id AS TEXT)) COLLATE NOCASE`
  ).bind(maintainerId, maintainerId).all<TelegramGroupRow>();
  return result.results;
}

function assertPositive(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(label + " must be positive");
}

function assertChatId(value: number): void {
  if (!Number.isSafeInteger(value) || value === 0) throw new TypeError("Telegram chat ID must be a non-zero integer");
}
