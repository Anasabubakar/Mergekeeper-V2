import {
  decryptProviderApiKey,
  encryptProviderApiKey,
  type EncryptedProviderApiKey
} from "../ai/provider-credentials.ts";

const MAX_BASE_URL_LENGTH = 2048;
const MAX_MODEL_LENGTH = 256;
const AI_PROVIDER_SETUP_TTL_MS = 10 * 60 * 1000;

export interface AiProviderConfigInput {
  baseUrl: string;
  model: string;
  apiKey: string;
  encryptionKey: string;
}

export interface AiProviderConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface AiProviderStatus {
  baseUrl: string;
  model: string;
}

export interface AiProviderSetupSession extends AiProviderStatus {
  expiresAt: string;
}

interface AiProviderRow {
  ai_base_url: string | null;
  ai_model: string | null;
  ai_api_key_ciphertext: string | null;
  ai_api_key_nonce: string | null;
  ai_api_key_version: number | null;
}

export async function configureAiProvider(
  database: D1Database,
  maintainerId: number,
  input: AiProviderConfigInput
): Promise<AiProviderStatus | null> {
  assertMaintainerId(maintainerId);
  const { baseUrl, model } = normalizeAiProviderDetails(input);
  const apiKey = normalizeApiKey(input.apiKey);
  const encrypted = await encryptProviderApiKey(apiKey, {
    maintainerId,
    encryptionKey: input.encryptionKey
  });

  const result = await database
    .prepare(
      `UPDATE maintainers
       SET ai_base_url = ?,
           ai_model = ?,
           ai_api_key_ciphertext = ?,
           ai_api_key_nonce = ?,
           ai_api_key_version = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    )
    .bind(
      baseUrl,
      model,
      encrypted.ciphertext,
      encrypted.nonce,
      encrypted.version,
      maintainerId
    )
    .run();

  if (result.meta.changes !== 1) {
    return null;
  }

  return { baseUrl, model };
}

export async function createAiProviderSetup(
  database: D1Database,
  maintainerId: number,
  input: AiProviderStatus,
  now = new Date()
): Promise<AiProviderSetupSession> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);
  const { baseUrl, model } = normalizeAiProviderDetails(input);
  const expiresAt = new Date(now.getTime() + AI_PROVIDER_SETUP_TTL_MS).toISOString();

  await database
    .prepare(
      `INSERT INTO ai_provider_setup_sessions (maintainer_id, base_url, model, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (maintainer_id) DO UPDATE SET
         base_url = excluded.base_url,
         model = excluded.model,
         expires_at = excluded.expires_at,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, baseUrl, model, expiresAt)
    .run();

  return { baseUrl, model, expiresAt };
}

export async function findActiveAiProviderSetup(
  database: D1Database,
  maintainerId: number,
  now = new Date()
): Promise<AiProviderSetupSession | null> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);

  const row = await database
    .prepare(
      `SELECT base_url, model, expires_at
       FROM ai_provider_setup_sessions
       WHERE maintainer_id = ?
         AND expires_at > ?`
    )
    .bind(maintainerId, now.toISOString())
    .first<{ base_url: string; model: string; expires_at: string }>();

  if (row === null) {
    return null;
  }

  return {
    baseUrl: row.base_url,
    model: row.model,
    expiresAt: row.expires_at
  };
}

export async function clearAiProviderSetup(
  database: D1Database,
  maintainerId: number
): Promise<void> {
  assertMaintainerId(maintainerId);

  await database
    .prepare("DELETE FROM ai_provider_setup_sessions WHERE maintainer_id = ?")
    .bind(maintainerId)
    .run();
}

export async function getAiProviderStatus(
  database: D1Database,
  maintainerId: number
): Promise<AiProviderStatus | null> {
  const row = await findAiProviderRow(database, maintainerId);

  if (row === null || !hasAiProviderConfiguration(row)) {
    return null;
  }

  return {
    baseUrl: row.ai_base_url,
    model: row.ai_model
  };
}

export async function loadAiProviderConfig(
  database: D1Database,
  maintainerId: number,
  encryptionKey: string
): Promise<AiProviderConfig | null> {
  const row = await findAiProviderRow(database, maintainerId);

  if (row === null || !hasAiProviderConfiguration(row)) {
    return null;
  }

  const apiKey = await decryptProviderApiKey(
    {
      ciphertext: row.ai_api_key_ciphertext,
      nonce: row.ai_api_key_nonce,
      version: row.ai_api_key_version
    },
    { maintainerId, encryptionKey }
  );

  return {
    baseUrl: row.ai_base_url,
    model: row.ai_model,
    apiKey
  };
}

export async function clearAiProviderConfig(
  database: D1Database,
  maintainerId: number
): Promise<boolean> {
  assertMaintainerId(maintainerId);

  const result = await database
    .prepare(
      `UPDATE maintainers
       SET ai_base_url = NULL,
           ai_model = NULL,
           ai_api_key_ciphertext = NULL,
           ai_api_key_nonce = NULL,
           ai_api_key_version = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    )
    .bind(maintainerId)
    .run();

  return result.meta.changes === 1;
}

async function findAiProviderRow(
  database: D1Database,
  maintainerId: number
): Promise<AiProviderRow | null> {
  assertMaintainerId(maintainerId);

  return database
    .prepare(
      `SELECT ai_base_url, ai_model, ai_api_key_ciphertext, ai_api_key_nonce, ai_api_key_version
       FROM maintainers
       WHERE id = ?`
    )
    .bind(maintainerId)
    .first<AiProviderRow>();
}

function hasAiProviderConfiguration(row: AiProviderRow): row is AiProviderRow & {
  ai_base_url: string;
  ai_model: string;
  ai_api_key_ciphertext: string;
  ai_api_key_nonce: string;
  ai_api_key_version: number;
} {
  const values = [
    row.ai_base_url,
    row.ai_model,
    row.ai_api_key_ciphertext,
    row.ai_api_key_nonce,
    row.ai_api_key_version
  ];

  if (values.every((value) => value === null)) {
    return false;
  }

  if (values.some((value) => value === null)) {
    throw new Error("AI provider configuration is incomplete");
  }

  return true;
}

export function normalizeAiProviderDetails(input: AiProviderStatus): AiProviderStatus {
  return {
    baseUrl: normalizeBaseUrl(input.baseUrl),
    model: normalizeModel(input.model)
  };
}

function normalizeBaseUrl(value: string): string {
  const candidate = value.trim();

  if (candidate.length === 0 || candidate.length > MAX_BASE_URL_LENGTH) {
    throw new TypeError("AI provider base URL must be between 1 and 2048 characters");
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new TypeError("AI provider base URL must be a valid URL");
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new TypeError("AI provider base URL must be an HTTPS URL without credentials, query, or hash");
  }

  return parsed.toString().replace(/\/$/, "");
}

function normalizeModel(value: string): string {
  const model = value.trim();

  if (model.length === 0 || model.length > MAX_MODEL_LENGTH || /\s/.test(model)) {
    throw new TypeError("AI provider model must be a non-empty token up to 256 characters");
  }

  return model;
}

function normalizeApiKey(value: string): string {
  const apiKey = value.trim();

  if (apiKey.length === 0 || apiKey.length > 4096 || /[\u0000-\u001f\u007f\s]/.test(apiKey)) {
    throw new TypeError("AI provider API key must be a non-empty single-line token");
  }

  return apiKey;
}

function assertMaintainerId(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError("Maintainer ID must be a positive integer");
  }
}

function assertValidDate(value: Date): void {
  if (Number.isNaN(value.getTime())) {
    throw new TypeError("Date must be valid");
  }
}
