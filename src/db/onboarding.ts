import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const CONNECTION_STATE_TTL_MS = 10 * 60 * 1000;

export interface MaintainerRow {
  id: number;
  telegram_user_id: number;
  allowlisted_email: string | null;
  ai_base_url: string | null;
  ai_model: string | null;
  ai_api_key_ciphertext: string | null;
  ai_api_key_nonce: string | null;
  ai_api_key_version: number | null;
  agent_enabled: number;
  created_at: string;
  updated_at: string;
}

export interface InviteRow {
  token_hash: string;
  created_by_maintainer_id: number;
  claimed_by_maintainer_id: number | null;
  expires_at: string;
  claimed_at: string | null;
  created_at: string;
}

export interface GitHubInstallationRow {
  id: number;
  maintainer_id: number;
  github_installation_id: number;
  github_account_id: number | null;
  github_account_login: string | null;
  github_account_type: string | null;
  active: number;
  created_at: string;
  updated_at: string;
}

export interface GitHubInstallationOwner {
  maintainerId: number;
  telegramUserId: number;
  installationId: number;
}

export interface CreatedToken {
  token: string;
  tokenHash: string;
  expiresAt: string;
}

export interface ClaimedInvite {
  maintainer: MaintainerRow;
  invite: InviteRow;
}

export interface GitHubInstallationInput {
  installationId: number;
  accountId?: number | null;
  accountLogin?: string | null;
  accountType?: string | null;
}

export interface CompletedGitHubConnection {
  maintainerId: number;
  installation: GitHubInstallationRow;
}

export interface ActiveGitHubConnectionState {
  maintainerId: number;
  expiresAt: string;
}

export async function findMaintainerByTelegramUserId(
  database: D1Database,
  telegramUserId: number
): Promise<MaintainerRow | null> {
  assertPositiveSafeInteger(telegramUserId, "Telegram user ID");

  return database
    .prepare(
      `SELECT id, telegram_user_id, allowlisted_email, ai_base_url, ai_model,
              ai_api_key_ciphertext, ai_api_key_nonce, ai_api_key_version,
              agent_enabled, created_at, updated_at
       FROM maintainers
       WHERE telegram_user_id = ?`
    )
    .bind(telegramUserId)
    .first<MaintainerRow>();
}

export async function findMaintainerById(
  database: D1Database,
  maintainerId: number
): Promise<MaintainerRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");

  return database
    .prepare(
      `SELECT id, telegram_user_id, allowlisted_email, ai_base_url, ai_model,
              ai_api_key_ciphertext, ai_api_key_nonce, ai_api_key_version,
              agent_enabled, created_at, updated_at
       FROM maintainers
       WHERE id = ?`
    )
    .bind(maintainerId)
    .first<MaintainerRow>();
}

export async function setMaintainerAgentEnabled(
  database: D1Database,
  maintainerId: number,
  enabled: boolean
): Promise<void> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");

  await database
    .prepare(
      `UPDATE maintainers
       SET agent_enabled = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    )
    .bind(enabled ? 1 : 0, maintainerId)
    .run();
}

export async function createMaintainerInvite(
  database: D1Database,
  createdByMaintainerId: number,
  now = new Date()
): Promise<CreatedToken> {
  assertPositiveSafeInteger(createdByMaintainerId, "Maintainer ID");
  assertValidDate(now);

  const token = createOpaqueToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();

  await database
    .prepare(
      `INSERT INTO maintainer_invites
         (token_hash, created_by_maintainer_id, expires_at)
       VALUES (?, ?, ?)`
    )
    .bind(tokenHash, createdByMaintainerId, expiresAt)
    .run();

  return { token, tokenHash, expiresAt };
}

export async function claimMaintainerInvite(
  database: D1Database,
  token: string,
  telegramUserId: number,
  now = new Date()
): Promise<ClaimedInvite | null> {
  assertOpaqueToken(token);
  assertPositiveSafeInteger(telegramUserId, "Telegram user ID");
  assertValidDate(now);

  const tokenHash = hashToken(token);
  const claimedAt = now.toISOString();
  const nowIso = claimedAt;

  const [, claimResult, result] = await database.batch([
    database
      .prepare(
        `INSERT INTO maintainers (telegram_user_id)
         SELECT ?
         WHERE EXISTS (
           SELECT 1
           FROM maintainer_invites
           WHERE token_hash = ?
             AND claimed_at IS NULL
             AND expires_at > ?
         )
         ON CONFLICT (telegram_user_id) DO NOTHING`
      )
      .bind(telegramUserId, tokenHash, nowIso),
    database
      .prepare(
        `UPDATE maintainer_invites
         SET claimed_by_maintainer_id = (
               SELECT id FROM maintainers WHERE telegram_user_id = ?
             ),
             claimed_at = ?
         WHERE token_hash = ?
           AND claimed_at IS NULL
           AND expires_at > ?`
      )
      .bind(telegramUserId, claimedAt, tokenHash, nowIso),
    database
      .prepare(
        `SELECT
           m.id AS maintainer_id,
           m.telegram_user_id,
           m.allowlisted_email,
           m.ai_base_url,
           m.ai_model,
           m.ai_api_key_ciphertext,
           m.ai_api_key_nonce,
           m.ai_api_key_version,
           m.agent_enabled,
           m.created_at AS maintainer_created_at,
           m.updated_at AS maintainer_updated_at,
           i.token_hash,
           i.created_by_maintainer_id,
           i.claimed_by_maintainer_id,
           i.expires_at,
           i.claimed_at,
           i.created_at AS invite_created_at
         FROM maintainer_invites i
         JOIN maintainers m ON m.id = i.claimed_by_maintainer_id
         WHERE i.token_hash = ?
           AND i.claimed_by_maintainer_id = (
             SELECT id FROM maintainers WHERE telegram_user_id = ?
           )`
      )
      .bind(tokenHash, telegramUserId)
  ]);

  if (claimResult.meta.changes !== 1 || result.results.length !== 1) {
    return null;
  }

  const row = result.results[0] as Record<string, unknown>;
  return {
    maintainer: {
      id: numberColumn(row.maintainer_id, "maintainer_id"),
      telegram_user_id: numberColumn(row.telegram_user_id, "telegram_user_id"),
      allowlisted_email: nullableStringColumn(row.allowlisted_email),
      ai_base_url: nullableStringColumn(row.ai_base_url),
      ai_model: nullableStringColumn(row.ai_model),
      ai_api_key_ciphertext: nullableStringColumn(row.ai_api_key_ciphertext),
      ai_api_key_nonce: nullableStringColumn(row.ai_api_key_nonce),
      ai_api_key_version: nullableIntegerColumn(row.ai_api_key_version),
      agent_enabled: numberColumn(row.agent_enabled, "agent_enabled"),
      created_at: stringColumn(row.maintainer_created_at, "maintainer_created_at"),
      updated_at: stringColumn(row.maintainer_updated_at, "maintainer_updated_at")
    },
    invite: {
      token_hash: stringColumn(row.token_hash, "token_hash"),
      created_by_maintainer_id: numberColumn(
        row.created_by_maintainer_id,
        "created_by_maintainer_id"
      ),
      claimed_by_maintainer_id: nullableIntegerColumn(row.claimed_by_maintainer_id),
      expires_at: stringColumn(row.expires_at, "expires_at"),
      claimed_at: stringColumn(row.claimed_at, "claimed_at"),
      created_at: stringColumn(row.invite_created_at, "invite_created_at")
    }
  };
}

export async function createGitHubConnectionState(
  database: D1Database,
  maintainerId: number,
  now = new Date()
): Promise<CreatedToken> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertValidDate(now);

  const token = createOpaqueToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(now.getTime() + CONNECTION_STATE_TTL_MS).toISOString();

  await database
    .prepare(
      `INSERT INTO github_connection_states (state_hash, maintainer_id, expires_at)
       VALUES (?, ?, ?)`
    )
    .bind(tokenHash, maintainerId, expiresAt)
    .run();

  return { token, tokenHash, expiresAt };
}

export async function findActiveGitHubConnectionState(
  database: D1Database,
  stateToken: string,
  now = new Date()
): Promise<ActiveGitHubConnectionState | null> {
  assertOpaqueToken(stateToken);
  assertValidDate(now);

  const row = await database
    .prepare(
      `SELECT maintainer_id, expires_at
       FROM github_connection_states
       WHERE state_hash = ?
         AND consumed_at IS NULL
         AND expires_at > ?`
    )
    .bind(hashToken(stateToken), now.toISOString())
    .first<{ maintainer_id: number; expires_at: string }>();

  if (row === null) {
    return null;
  }

  return {
    maintainerId: numberColumn(row.maintainer_id, "maintainer_id"),
    expiresAt: stringColumn(row.expires_at, "expires_at")
  };
}

export async function completeGitHubConnection(
  database: D1Database,
  stateToken: string,
  installation: GitHubInstallationInput,
  now = new Date()
): Promise<CompletedGitHubConnection | null> {
  assertOpaqueToken(stateToken);
  assertPositiveSafeInteger(installation.installationId, "GitHub installation ID");
  assertOptionalPositiveSafeInteger(installation.accountId, "GitHub account ID");
  assertOptionalString(installation.accountLogin, "GitHub account login");
  assertOptionalString(installation.accountType, "GitHub account type");
  assertValidDate(now);

  const stateHash = hashToken(stateToken);
  const nowIso = now.toISOString();
  const [, consumeResult, result] = await database.batch([
    database
      .prepare(
        `INSERT INTO github_installations (
           maintainer_id,
           github_installation_id,
           github_account_id,
           github_account_login,
           github_account_type
         )
         SELECT maintainer_id, ?, ?, ?, ?
         FROM github_connection_states
         WHERE state_hash = ?
           AND consumed_at IS NULL
           AND expires_at > ?
         ON CONFLICT (github_installation_id) DO UPDATE SET
           github_account_id = excluded.github_account_id,
           github_account_login = excluded.github_account_login,
           github_account_type = excluded.github_account_type,
           active = 1,
           updated_at = CURRENT_TIMESTAMP`
      )
      .bind(
        installation.installationId,
        installation.accountId ?? null,
        installation.accountLogin ?? null,
        installation.accountType ?? null,
        stateHash,
        nowIso
      ),
    database
      .prepare(
        `UPDATE github_connection_states
         SET github_installation_id = ?, consumed_at = ?
         WHERE state_hash = ?
           AND consumed_at IS NULL
           AND expires_at > ?`
      )
      .bind(installation.installationId, nowIso, stateHash, nowIso),
    database
      .prepare(
        `SELECT
           cs.maintainer_id,
           gi.id,
           gi.github_installation_id,
           gi.github_account_id,
           gi.github_account_login,
           gi.github_account_type,
           gi.active,
           gi.created_at,
           gi.updated_at
         FROM github_connection_states cs
         JOIN github_installations gi
           ON gi.github_installation_id = cs.github_installation_id
          AND gi.maintainer_id = cs.maintainer_id
         WHERE cs.state_hash = ?
           AND cs.github_installation_id = ?
           AND cs.consumed_at = ?`
      )
      .bind(stateHash, installation.installationId, nowIso)
  ]);

  if (consumeResult.meta.changes !== 1 || result.results.length !== 1) {
    return null;
  }

  const row = result.results[0] as Record<string, unknown>;
  return {
    maintainerId: numberColumn(row.maintainer_id, "maintainer_id"),
    installation: {
      id: numberColumn(row.id, "id"),
      maintainer_id: numberColumn(row.maintainer_id, "maintainer_id"),
      github_installation_id: numberColumn(
        row.github_installation_id,
        "github_installation_id"
      ),
      github_account_id: nullableIntegerColumn(row.github_account_id),
      github_account_login: nullableStringColumn(row.github_account_login),
      github_account_type: nullableStringColumn(row.github_account_type),
      active: numberColumn(row.active, "active"),
      created_at: stringColumn(row.created_at, "created_at"),
      updated_at: stringColumn(row.updated_at, "updated_at")
    }
  };
}

export async function findInstallationByGitHubId(
  database: D1Database,
  maintainerId: number,
  githubInstallationId: number
): Promise<GitHubInstallationRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(githubInstallationId, "GitHub installation ID");

  return database
    .prepare(
      `SELECT id, maintainer_id, github_installation_id, github_account_id,
              github_account_login, github_account_type, active, created_at, updated_at
       FROM github_installations
       WHERE maintainer_id = ?
         AND github_installation_id = ?`
    )
    .bind(maintainerId, githubInstallationId)
    .first<GitHubInstallationRow>();
}

export async function findActiveInstallationOwner(
  database: D1Database,
  githubInstallationId: number
): Promise<GitHubInstallationOwner | null> {
  assertPositiveSafeInteger(githubInstallationId, "GitHub installation ID");

  const row = await database
    .prepare(
      `SELECT gi.maintainer_id, m.telegram_user_id, gi.github_installation_id
       FROM github_installations gi
       JOIN maintainers m ON m.id = gi.maintainer_id
       WHERE gi.github_installation_id = ?
         AND gi.active = 1
         AND m.agent_enabled = 1`
    )
    .bind(githubInstallationId)
    .first<{
      maintainer_id: number;
      telegram_user_id: number;
      github_installation_id: number;
    }>();

  if (row === null) {
    return null;
  }

  return {
    maintainerId: numberColumn(row.maintainer_id, "maintainer_id"),
    telegramUserId: numberColumn(row.telegram_user_id, "telegram_user_id"),
    installationId: numberColumn(row.github_installation_id, "github_installation_id")
  };
}

function createOpaqueToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function assertOpaqueToken(value: string): void {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(value)) {
    throw new TypeError("Token must be a base64url string");
  }
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertOptionalPositiveSafeInteger(value: number | null | undefined, label: string): void {
  if (value !== null && value !== undefined) {
    assertPositiveSafeInteger(value, label);
  }
}

function assertOptionalString(value: string | null | undefined, label: string): void {
  if (value !== null && value !== undefined && value.length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}

function assertValidDate(value: Date): void {
  if (Number.isNaN(value.getTime())) {
    throw new TypeError("Date must be valid");
  }
}

function numberColumn(value: unknown, column: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`Database column ${column} was not an integer`);
  }

  return value;
}

function nullableIntegerColumn(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  return numberColumn(value, "nullable integer");
}

function stringColumn(value: unknown, column: string): string {
  if (typeof value !== "string") {
    throw new Error(`Database column ${column} was not text`);
  }

  return value;
}

function nullableStringColumn(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  return stringColumn(value, "nullable text");
}
