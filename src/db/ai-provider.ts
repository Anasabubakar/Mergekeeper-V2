import {
  decryptProviderApiKey,
  encryptProviderApiKey,
  type EncryptedProviderApiKey
} from "../ai/provider-credentials.ts";
import type { AiResponseFormat } from "../ai/provider-templates.ts";

const MAX_BASE_URL_LENGTH = 2048;
const MAX_MODEL_LENGTH = 256;
const AI_PROVIDER_SETUP_TTL_MS = 10 * 60 * 1000;

export interface AiProviderConfigInput {
  baseUrl: string;
  model: string;
  apiKey: string;
  encryptionKey: string;
  responseFormat?: AiResponseFormat;
  templateId?: string | null;
}

export interface AiProviderConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  responseFormat?: AiResponseFormat;
  templateId?: string | null;
}

export interface AiProviderStatus {
  baseUrl: string;
  model: string;
  responseFormat?: AiResponseFormat;
  templateId?: string | null;
}

export type AiProviderSetupSession =
  | { stage: "base_url"; baseUrl: null; model: null; expiresAt: string }
  | { stage: "model"; baseUrl: string; model: null; expiresAt: string }
  | { stage: "api_key"; baseUrl: string; model: string; responseFormat?: AiResponseFormat; templateId?: string | null; expiresAt: string };

interface AiProviderRow {
  ai_base_url: string | null;
  ai_model: string | null;
  ai_api_key_ciphertext: string | null;
  ai_api_key_nonce: string | null;
  ai_api_key_version: number | null;
  ai_response_format: AiResponseFormat | null;
  ai_provider_template: string | null;
}

export async function configureAiProvider(
  database: D1Database,
  maintainerId: number,
  input: AiProviderConfigInput
): Promise<AiProviderStatus | null> {
  assertMaintainerId(maintainerId);
  const { baseUrl, model, responseFormat, templateId } = normalizeAiProviderDetails(input);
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
           ai_response_format = ?,
           ai_provider_template = ?,
           ai_api_key_ciphertext = ?,
           ai_api_key_nonce = ?,
           ai_api_key_version = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    )
    .bind(
      baseUrl,
      model,
      responseFormat,
      templateId,
      encrypted.ciphertext,
      encrypted.nonce,
      encrypted.version,
      maintainerId
    )
    .run();

  if (result.meta.changes !== 1) {
    return null;
  }

  return { baseUrl, model, ...(responseFormat === "openai_chat" && templateId === null ? {} : { responseFormat, templateId }) };
}

export async function createAiProviderSetup(
  database: D1Database,
  maintainerId: number,
  input: Pick<AiProviderStatus, "baseUrl" | "model"> & Partial<Pick<AiProviderStatus, "responseFormat" | "templateId">>,
  now = new Date()
): Promise<Extract<AiProviderSetupSession, { stage: "api_key" }>> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);
  const { baseUrl, model, responseFormat, templateId } = normalizeAiProviderDetails(input);
  const expiresAt = new Date(now.getTime() + AI_PROVIDER_SETUP_TTL_MS).toISOString();

  await database
    .prepare(
      `INSERT INTO ai_provider_setup_sessions (maintainer_id, stage, base_url, model, response_format, template_id, expires_at)
       VALUES (?, 'api_key', ?, ?, ?, ?, ?)
       ON CONFLICT (maintainer_id) DO UPDATE SET
         stage = excluded.stage,
         base_url = excluded.base_url,
         model = excluded.model,
         response_format = excluded.response_format,
         template_id = excluded.template_id,
         expires_at = excluded.expires_at,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, baseUrl, model, responseFormat, templateId, expiresAt)
    .run();

  return { stage: "api_key", baseUrl, model, ...(responseFormat === "openai_chat" && templateId === null ? {} : { responseFormat, templateId }), expiresAt };
}

export async function createAiProviderTemplateSetup(
  database: D1Database,
  maintainerId: number,
  input: Pick<AiProviderStatus, "baseUrl"> & Partial<Pick<AiProviderStatus, "responseFormat" | "templateId">>,
  now = new Date()
): Promise<Extract<AiProviderSetupSession, { stage: "model" }>> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const responseFormat = input.responseFormat ?? "openai_chat";
  const templateId = input.templateId ?? null;
  const expiresAt = new Date(now.getTime() + AI_PROVIDER_SETUP_TTL_MS).toISOString();

  await database
    .prepare(
      `INSERT INTO ai_provider_setup_sessions (maintainer_id, stage, base_url, model, response_format, template_id, expires_at)
       VALUES (?, 'model', ?, NULL, ?, ?, ?)
       ON CONFLICT (maintainer_id) DO UPDATE SET
         stage = excluded.stage,
         base_url = excluded.base_url,
         model = NULL,
         response_format = excluded.response_format,
         template_id = excluded.template_id,
         expires_at = excluded.expires_at,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, baseUrl, responseFormat, templateId, expiresAt)
    .run();

  return { stage: "model", baseUrl, model: null, expiresAt };
}

export async function createCustomAiProviderSetup(
  database: D1Database,
  maintainerId: number,
  now = new Date()
): Promise<Extract<AiProviderSetupSession, { stage: "base_url" }>> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);
  const expiresAt = new Date(now.getTime() + AI_PROVIDER_SETUP_TTL_MS).toISOString();

  await database
    .prepare(
      `INSERT INTO ai_provider_setup_sessions (maintainer_id, stage, base_url, model, response_format, template_id, expires_at)
       VALUES (?, 'base_url', NULL, NULL, 'openai_chat', NULL, ?)
       ON CONFLICT (maintainer_id) DO UPDATE SET
         stage = excluded.stage,
         base_url = NULL,
         model = NULL,
         response_format = 'openai_chat',
         template_id = NULL,
         expires_at = excluded.expires_at,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, expiresAt)
    .run();

  return { stage: "base_url", baseUrl: null, model: null, expiresAt };
}

export async function setAiProviderSetupBaseUrl(
  database: D1Database,
  maintainerId: number,
  value: string,
  now = new Date()
): Promise<string | null> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);
  const baseUrl = normalizeBaseUrl(value);
  const result = await database
    .prepare(
      `UPDATE ai_provider_setup_sessions
       SET stage = 'model', base_url = ?, updated_at = CURRENT_TIMESTAMP
       WHERE maintainer_id = ? AND stage = 'base_url' AND expires_at > ?`
    )
    .bind(baseUrl, maintainerId, now.toISOString())
    .run();

  return result.meta.changes === 1 ? baseUrl : null;
}

export async function setAiProviderSetupModel(
  database: D1Database,
  maintainerId: number,
  value: string,
  now = new Date()
): Promise<string | null> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);
  const model = normalizeModel(value);
  const result = await database
    .prepare(
      `UPDATE ai_provider_setup_sessions
       SET stage = 'api_key', model = ?, updated_at = CURRENT_TIMESTAMP
       WHERE maintainer_id = ? AND stage = 'model' AND expires_at > ?`
    )
    .bind(model, maintainerId, now.toISOString())
    .run();

  return result.meta.changes === 1 ? model : null;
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
      `SELECT stage, base_url, model, response_format, template_id, expires_at
       FROM ai_provider_setup_sessions
       WHERE maintainer_id = ?
         AND expires_at > ?`
    )
    .bind(maintainerId, now.toISOString())
    .first<{
      stage: "base_url" | "model" | "api_key";
      base_url: string | null;
      model: string | null;
      response_format: AiResponseFormat | null;
      template_id: string | null;
      expires_at: string;
    }>();

  if (row === null) {
    return null;
  }

  if (row.stage === "base_url" && row.base_url === null && row.model === null) {
    return { stage: row.stage, baseUrl: null, model: null, expiresAt: row.expires_at };
  }

  if (row.stage === "model" && row.base_url !== null && row.model === null) {
    return { stage: row.stage, baseUrl: row.base_url, model: null, expiresAt: row.expires_at };
  }

  if (row.stage === "api_key" && row.base_url !== null && row.model !== null) {
    return {
      stage: row.stage,
      baseUrl: row.base_url,
      model: row.model,
      responseFormat: row.response_format ?? "openai_chat",
      templateId: row.template_id ?? null,
      expiresAt: row.expires_at
    };
  }

  throw new Error("AI provider setup session is inconsistent");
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
    model: row.ai_model,
    ...(row.ai_response_format !== "openai_chat" || row.ai_provider_template !== null ? { responseFormat: row.ai_response_format ?? "openai_chat", templateId: row.ai_provider_template ?? null } : {})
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
    apiKey,
    ...(row.ai_response_format !== "openai_chat" || row.ai_provider_template !== null ? { responseFormat: row.ai_response_format ?? "openai_chat", templateId: row.ai_provider_template ?? null } : {})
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
           ai_response_format = NULL,
           ai_provider_template = NULL,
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
      `SELECT ai_base_url, ai_model, ai_api_key_ciphertext, ai_api_key_nonce, ai_api_key_version, ai_response_format, ai_provider_template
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

export function normalizeAiProviderDetails(input: Pick<AiProviderStatus, "baseUrl" | "model"> & Partial<Pick<AiProviderStatus, "responseFormat" | "templateId">>): AiProviderStatus {
  return {
    baseUrl: normalizeBaseUrl(input.baseUrl),
    model: normalizeModel(input.model),
    responseFormat: input.responseFormat ?? "openai_chat",
    templateId: input.templateId ?? null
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
