export interface TelegramInputSession {
  maintainerId: number;
  repositoryId: number;
  repositoryFullName: string;
  inputKind: "repository_guidance" | "remote_mcp_url";
}

export async function startRepositoryGuidanceInput(
  database: D1Database,
  maintainerId: number,
  repositoryId: number
): Promise<TelegramInputSession | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repositoryId, "Repository ID");

  await database
    .prepare(
      `INSERT INTO telegram_input_sessions (maintainer_id, repo_id, input_kind)
       SELECT ?, id, 'repository_guidance'
       FROM repos
       WHERE id = ?
         AND maintainer_id = ?
         AND active = 1
       ON CONFLICT (maintainer_id) DO UPDATE SET
         repo_id = excluded.repo_id,
         input_kind = excluded.input_kind,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, repositoryId, maintainerId)
    .run();

  return getTelegramInputSession(database, maintainerId);
}

export async function startRemoteMcpUrlInput(
  database: D1Database,
  maintainerId: number,
  repositoryId: number
): Promise<TelegramInputSession | null> {
  return startTelegramInput(database, maintainerId, repositoryId, "remote_mcp_url");
}

export async function getTelegramInputSession(
  database: D1Database,
  maintainerId: number
): Promise<TelegramInputSession | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");

  const row = await database
    .prepare(
      `SELECT s.maintainer_id, s.repo_id, s.input_kind, r.full_name
       FROM telegram_input_sessions s
       INNER JOIN repos r
         ON r.id = s.repo_id
        AND r.maintainer_id = s.maintainer_id
        AND r.active = 1
       WHERE s.maintainer_id = ?`
    )
    .bind(maintainerId)
    .first<{
      maintainer_id: number;
      repo_id: number;
      input_kind: string;
      full_name: string;
    }>();

  if (
    row === null ||
    (row.input_kind !== "repository_guidance" && row.input_kind !== "remote_mcp_url")
  ) {
    return null;
  }

  return {
    maintainerId: row.maintainer_id,
    repositoryId: row.repo_id,
    repositoryFullName: row.full_name,
    inputKind: row.input_kind
  };
}

async function startTelegramInput(
  database: D1Database,
  maintainerId: number,
  repositoryId: number,
  inputKind: TelegramInputSession["inputKind"]
): Promise<TelegramInputSession | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repositoryId, "Repository ID");

  await database
    .prepare(
      `INSERT INTO telegram_input_sessions (maintainer_id, repo_id, input_kind)
       SELECT ?, id, ?
       FROM repos
       WHERE id = ?
         AND maintainer_id = ?
         AND active = 1
       ON CONFLICT (maintainer_id) DO UPDATE SET
         repo_id = excluded.repo_id,
         input_kind = excluded.input_kind,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, inputKind, repositoryId, maintainerId)
    .run();

  return getTelegramInputSession(database, maintainerId);
}

export async function clearTelegramInputSession(
  database: D1Database,
  maintainerId: number
): Promise<void> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");

  await database
    .prepare("DELETE FROM telegram_input_sessions WHERE maintainer_id = ?")
    .bind(maintainerId)
    .run();
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`);
  }
}
