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

/** One configured provider, decrypted and ready to call. Priority 1 is the primary. */
export interface AiProviderRecord extends AiProviderConfig {
  id: number;
  priority: number;
  label: string | null;
  enabled: boolean;
}

/** Bounds how long a single review can spend failing over before it gives up. */
export const MAX_PROVIDERS_PER_MAINTAINER = 5;

/** Whether the wizard in flight replaces the primary provider or appends a fallback. */
export type AiProviderSetupIntent = "replace_primary" | "add";

export type AiProviderSetupSession =
  | { stage: "base_url"; baseUrl: null; model: null; intent: AiProviderSetupIntent; expiresAt: string }
  | { stage: "model"; baseUrl: string; model: null; intent: AiProviderSetupIntent; expiresAt: string }
  | { stage: "api_key"; baseUrl: string; model: string; responseFormat?: AiResponseFormat; templateId?: string | null; intent: AiProviderSetupIntent; expiresAt: string };

interface AiProviderRow {
  id: number;
  priority: number;
  label: string | null;
  base_url: string;
  model: string;
  api_key_ciphertext: string;
  api_key_nonce: string;
  api_key_version: number;
  response_format: AiResponseFormat | null;
  provider_template: string | null;
  enabled: number;
}

const PROVIDER_COLUMNS =
  "id, priority, label, base_url, model, api_key_ciphertext, api_key_nonce, api_key_version, response_format, provider_template, enabled";

/** Replaces the maintainer's primary (priority 1) provider, leaving any fallbacks intact. */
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
      `INSERT INTO ai_providers (
         maintainer_id, priority, base_url, model, response_format, provider_template,
         api_key_ciphertext, api_key_nonce, api_key_version
       )
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (maintainer_id, priority) DO UPDATE SET
         base_url = excluded.base_url,
         model = excluded.model,
         response_format = excluded.response_format,
         provider_template = excluded.provider_template,
         api_key_ciphertext = excluded.api_key_ciphertext,
         api_key_nonce = excluded.api_key_nonce,
         api_key_version = excluded.api_key_version,
         enabled = 1,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(
      maintainerId,
      baseUrl,
      model,
      responseFormat,
      templateId,
      encrypted.ciphertext,
      encrypted.nonce,
      encrypted.version
    )
    .run();

  if (result.meta.changes !== 1) {
    return null;
  }

  return { baseUrl, model, ...(responseFormat === "openai_chat" && templateId === null ? {} : { responseFormat, templateId }) };
}

/**
 * Appends a fallback provider after the ones already configured. Reviews walk this list in
 * priority order, so a rate-limited or offline primary no longer fails the whole review.
 */
export async function addAiProvider(
  database: D1Database,
  maintainerId: number,
  input: AiProviderConfigInput & { label?: string | null }
): Promise<AiProviderStatus | null> {
  assertMaintainerId(maintainerId);
  const { baseUrl, model, responseFormat, templateId } = normalizeAiProviderDetails(input);
  const apiKey = normalizeApiKey(input.apiKey);
  const encrypted = await encryptProviderApiKey(apiKey, {
    maintainerId,
    encryptionKey: input.encryptionKey
  });

  const existing = await database
    .prepare("SELECT COUNT(*) AS total, COALESCE(MAX(priority), 0) AS max_priority FROM ai_providers WHERE maintainer_id = ?")
    .bind(maintainerId)
    .first<{ total: number; max_priority: number }>();

  if (existing !== null && existing.total >= MAX_PROVIDERS_PER_MAINTAINER) {
    throw new TypeError("At most " + MAX_PROVIDERS_PER_MAINTAINER + " AI providers can be configured");
  }

  const result = await database
    .prepare(
      `INSERT INTO ai_providers (
         maintainer_id, priority, label, base_url, model, response_format, provider_template,
         api_key_ciphertext, api_key_nonce, api_key_version
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      maintainerId,
      (existing?.max_priority ?? 0) + 1,
      input.label ?? null,
      baseUrl,
      model,
      responseFormat,
      templateId,
      encrypted.ciphertext,
      encrypted.nonce,
      encrypted.version
    )
    .run();

  if (result.meta.changes !== 1) {
    return null;
  }

  return { baseUrl, model, ...(responseFormat === "openai_chat" && templateId === null ? {} : { responseFormat, templateId }) };
}

/**
 * Every usable provider for this maintainer, decrypted and in fallback order. The review
 * pipeline tries these one after another; an empty list means AI review is unconfigured.
 */
export async function listAiProviders(
  database: D1Database,
  maintainerId: number,
  encryptionKey: string
): Promise<AiProviderRecord[]> {
  assertMaintainerId(maintainerId);

  const result = await database
    .prepare(
      `SELECT ${PROVIDER_COLUMNS}
       FROM ai_providers
       WHERE maintainer_id = ? AND enabled = 1
       ORDER BY priority ASC`
    )
    .bind(maintainerId)
    .all<AiProviderRow>();

  const providers: AiProviderRecord[] = [];

  for (const row of result.results ?? []) {
    providers.push({
      id: row.id,
      priority: row.priority,
      label: row.label,
      enabled: row.enabled === 1,
      baseUrl: row.base_url,
      model: row.model,
      apiKey: await decryptProviderApiKey(
        { ciphertext: row.api_key_ciphertext, nonce: row.api_key_nonce, version: row.api_key_version },
        { maintainerId, encryptionKey }
      ),
      responseFormat: row.response_format ?? "openai_chat",
      templateId: row.provider_template
    });
  }

  return providers;
}

/** Provider list for display; no API keys are decrypted. */
export async function listAiProviderStatuses(
  database: D1Database,
  maintainerId: number
): Promise<Array<AiProviderStatus & { id: number; priority: number; label: string | null; enabled: boolean }>> {
  assertMaintainerId(maintainerId);

  const result = await database
    .prepare(
      `SELECT ${PROVIDER_COLUMNS}
       FROM ai_providers
       WHERE maintainer_id = ?
       ORDER BY priority ASC`
    )
    .bind(maintainerId)
    .all<AiProviderRow>();

  return (result.results ?? []).map((row) => ({
    id: row.id,
    priority: row.priority,
    label: row.label,
    enabled: row.enabled === 1,
    baseUrl: row.base_url,
    model: row.model,
    responseFormat: row.response_format ?? "openai_chat",
    templateId: row.provider_template
  }));
}

export async function removeAiProvider(
  database: D1Database,
  maintainerId: number,
  providerId: number
): Promise<boolean> {
  assertMaintainerId(maintainerId);
  assertMaintainerId(providerId);

  const result = await database
    .prepare("DELETE FROM ai_providers WHERE maintainer_id = ? AND id = ?")
    .bind(maintainerId, providerId)
    .run();

  if (result.meta.changes !== 1) {
    return false;
  }

  await renumberAiProviderPriorities(database, maintainerId);
  return true;
}

export async function setAiProviderEnabled(
  database: D1Database,
  maintainerId: number,
  providerId: number,
  enabled: boolean
): Promise<boolean> {
  assertMaintainerId(maintainerId);
  assertMaintainerId(providerId);

  const result = await database
    .prepare(
      `UPDATE ai_providers SET enabled = ?, updated_at = CURRENT_TIMESTAMP
       WHERE maintainer_id = ? AND id = ?`
    )
    .bind(enabled ? 1 : 0, maintainerId, providerId)
    .run();

  return result.meta.changes === 1;
}

/**
 * Rewrites the fallback order. Priorities are shifted out of range first because
 * (maintainer_id, priority) is unique, so an in-place swap would collide mid-update.
 */
export async function reorderAiProviders(
  database: D1Database,
  maintainerId: number,
  orderedProviderIds: number[]
): Promise<boolean> {
  assertMaintainerId(maintainerId);

  const owned = await database
    .prepare("SELECT id FROM ai_providers WHERE maintainer_id = ? ORDER BY priority ASC")
    .bind(maintainerId)
    .all<{ id: number }>();
  const ownedIds = (owned.results ?? []).map((row) => row.id);

  if (
    orderedProviderIds.length !== ownedIds.length ||
    new Set(orderedProviderIds).size !== orderedProviderIds.length ||
    !orderedProviderIds.every((id) => ownedIds.includes(id))
  ) {
    return false;
  }

  const statements = [
    ...orderedProviderIds.map((id, index) =>
      database
        .prepare("UPDATE ai_providers SET priority = ?, updated_at = CURRENT_TIMESTAMP WHERE maintainer_id = ? AND id = ?")
        .bind(-(index + 1), maintainerId, id)
    ),
    ...orderedProviderIds.map((id, index) =>
      database
        .prepare("UPDATE ai_providers SET priority = ?, updated_at = CURRENT_TIMESTAMP WHERE maintainer_id = ? AND id = ?")
        .bind(index + 1, maintainerId, id)
    )
  ];

  await database.batch(statements);
  return true;
}

async function renumberAiProviderPriorities(database: D1Database, maintainerId: number): Promise<void> {
  const remaining = await database
    .prepare("SELECT id FROM ai_providers WHERE maintainer_id = ? ORDER BY priority ASC")
    .bind(maintainerId)
    .all<{ id: number }>();
  const ids = (remaining.results ?? []).map((row) => row.id);

  if (ids.length === 0) {
    return;
  }

  await reorderAiProviders(database, maintainerId, ids);
}

export async function createAiProviderSetup(
  database: D1Database,
  maintainerId: number,
  input: Pick<AiProviderStatus, "baseUrl" | "model"> & Partial<Pick<AiProviderStatus, "responseFormat" | "templateId">>,
  now = new Date(),
  intent: AiProviderSetupIntent = "replace_primary"
): Promise<Extract<AiProviderSetupSession, { stage: "api_key" }>> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);
  const { baseUrl, model, responseFormat, templateId } = normalizeAiProviderDetails(input);
  const expiresAt = new Date(now.getTime() + AI_PROVIDER_SETUP_TTL_MS).toISOString();

  await database
    .prepare(
      `INSERT INTO ai_provider_setup_sessions (maintainer_id, stage, base_url, model, response_format, template_id, intent, expires_at)
       VALUES (?, 'api_key', ?, ?, ?, ?, ?, ?)
       ON CONFLICT (maintainer_id) DO UPDATE SET
         stage = excluded.stage,
         base_url = excluded.base_url,
         model = excluded.model,
         response_format = excluded.response_format,
         template_id = excluded.template_id,
         intent = excluded.intent,
         expires_at = excluded.expires_at,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, baseUrl, model, responseFormat, templateId, intent, expiresAt)
    .run();

  return { stage: "api_key", baseUrl, model, ...(responseFormat === "openai_chat" && templateId === null ? {} : { responseFormat, templateId }), intent, expiresAt };
}

export async function createAiProviderTemplateSetup(
  database: D1Database,
  maintainerId: number,
  input: Pick<AiProviderStatus, "baseUrl"> & Partial<Pick<AiProviderStatus, "responseFormat" | "templateId">>,
  now = new Date(),
  intent: AiProviderSetupIntent = "replace_primary"
): Promise<Extract<AiProviderSetupSession, { stage: "model" }>> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const responseFormat = input.responseFormat ?? "openai_chat";
  const templateId = input.templateId ?? null;
  const expiresAt = new Date(now.getTime() + AI_PROVIDER_SETUP_TTL_MS).toISOString();

  await database
    .prepare(
      `INSERT INTO ai_provider_setup_sessions (maintainer_id, stage, base_url, model, response_format, template_id, intent, expires_at)
       VALUES (?, 'model', ?, NULL, ?, ?, ?, ?)
       ON CONFLICT (maintainer_id) DO UPDATE SET
         stage = excluded.stage,
         base_url = excluded.base_url,
         model = NULL,
         response_format = excluded.response_format,
         template_id = excluded.template_id,
         intent = excluded.intent,
         expires_at = excluded.expires_at,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, baseUrl, responseFormat, templateId, intent, expiresAt)
    .run();

  return { stage: "model", baseUrl, model: null, intent, expiresAt };
}

export async function createCustomAiProviderSetup(
  database: D1Database,
  maintainerId: number,
  now = new Date(),
  intent: AiProviderSetupIntent = "replace_primary"
): Promise<Extract<AiProviderSetupSession, { stage: "base_url" }>> {
  assertMaintainerId(maintainerId);
  assertValidDate(now);
  const expiresAt = new Date(now.getTime() + AI_PROVIDER_SETUP_TTL_MS).toISOString();

  await database
    .prepare(
      `INSERT INTO ai_provider_setup_sessions (maintainer_id, stage, base_url, model, response_format, template_id, intent, expires_at)
       VALUES (?, 'base_url', NULL, NULL, 'openai_chat', NULL, ?, ?)
       ON CONFLICT (maintainer_id) DO UPDATE SET
         stage = excluded.stage,
         base_url = NULL,
         model = NULL,
         response_format = 'openai_chat',
         template_id = NULL,
         intent = excluded.intent,
         expires_at = excluded.expires_at,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(maintainerId, intent, expiresAt)
    .run();

  return { stage: "base_url", baseUrl: null, model: null, intent, expiresAt };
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
      `SELECT stage, base_url, model, response_format, template_id, intent, expires_at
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
      intent: AiProviderSetupIntent | null;
      expires_at: string;
    }>();

  if (row === null) {
    return null;
  }

  const intent = row.intent ?? "replace_primary";

  if (row.stage === "base_url" && row.base_url === null && row.model === null) {
    return { stage: row.stage, baseUrl: null, model: null, intent, expiresAt: row.expires_at };
  }

  if (row.stage === "model" && row.base_url !== null && row.model === null) {
    return { stage: row.stage, baseUrl: row.base_url, model: null, intent, expiresAt: row.expires_at };
  }

  if (row.stage === "api_key" && row.base_url !== null && row.model !== null) {
    return {
      stage: row.stage,
      baseUrl: row.base_url,
      model: row.model,
      responseFormat: row.response_format ?? "openai_chat",
      templateId: row.template_id ?? null,
      intent,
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

  if (row === null) {
    return null;
  }

  return {
    baseUrl: row.base_url,
    model: row.model,
    ...(row.response_format !== "openai_chat" || row.provider_template !== null ? { responseFormat: row.response_format ?? "openai_chat", templateId: row.provider_template ?? null } : {})
  };
}

export async function loadAiProviderConfig(
  database: D1Database,
  maintainerId: number,
  encryptionKey: string
): Promise<AiProviderConfig | null> {
  const row = await findAiProviderRow(database, maintainerId);

  if (row === null) {
    return null;
  }

  const apiKey = await decryptProviderApiKey(
    {
      ciphertext: row.api_key_ciphertext,
      nonce: row.api_key_nonce,
      version: row.api_key_version
    },
    { maintainerId, encryptionKey }
  );

  return {
    baseUrl: row.base_url,
    model: row.model,
    apiKey,
    ...(row.response_format !== "openai_chat" || row.provider_template !== null ? { responseFormat: row.response_format ?? "openai_chat", templateId: row.provider_template ?? null } : {})
  };
}

/** Disconnects AI review entirely, fallbacks included. */
export async function clearAiProviderConfig(
  database: D1Database,
  maintainerId: number
): Promise<boolean> {
  assertMaintainerId(maintainerId);

  const result = await database
    .prepare("DELETE FROM ai_providers WHERE maintainer_id = ?")
    .bind(maintainerId)
    .run();

  return result.meta.changes >= 1;
}

/** The primary (priority 1) provider, or the next enabled one if the primary was disabled. */
async function findAiProviderRow(
  database: D1Database,
  maintainerId: number
): Promise<AiProviderRow | null> {
  assertMaintainerId(maintainerId);

  return database
    .prepare(
      `SELECT ${PROVIDER_COLUMNS}
       FROM ai_providers
       WHERE maintainer_id = ? AND enabled = 1
       ORDER BY priority ASC
       LIMIT 1`
    )
    .bind(maintainerId)
    .first<AiProviderRow>();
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
