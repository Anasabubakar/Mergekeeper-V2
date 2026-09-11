import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";

import {
  decryptProviderApiKey,
  encryptProviderApiKey
} from "../src/ai/provider-credentials.ts";
import {
  clearAiProviderConfig,
  clearAiProviderSetup,
  configureAiProvider,
  createAiProviderSetup,
  createCustomAiProviderSetup,
  findActiveAiProviderSetup,
  getAiProviderStatus,
  loadAiProviderConfig,
  setAiProviderSetupBaseUrl,
  setAiProviderSetupModel
} from "../src/db/ai-provider.ts";

const encryptionKey = Buffer.from("a".repeat(32)).toString("base64url");
const providerApiKey = "sk-test-provider-key-123456789";

test("encrypts provider keys with a maintainer-bound AES-GCM context", async () => {
  const encrypted = await encryptProviderApiKey(providerApiKey, {
    maintainerId: 7,
    encryptionKey
  });

  assert.equal(encrypted.version, 1);
  assert.match(encrypted.ciphertext, /^[A-Za-z0-9_-]+$/);
  assert.match(encrypted.nonce, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(encrypted.ciphertext.includes(providerApiKey), false);
  assert.equal(
    await decryptProviderApiKey(encrypted, { maintainerId: 7, encryptionKey }),
    providerApiKey
  );
  await assert.rejects(
    decryptProviderApiKey(encrypted, { maintainerId: 8, encryptionKey }),
    /could not be decrypted/
  );
});

test("rejects invalid encryption material without accepting plaintext storage", async () => {
  await assert.rejects(
    encryptProviderApiKey(providerApiKey, {
      maintainerId: 7,
      encryptionKey: Buffer.from("too-short").toString("base64url")
    }),
    /32 bytes/
  );
  await assert.rejects(
    encryptProviderApiKey("key with whitespace", { maintainerId: 7, encryptionKey }),
    /single-line token/
  );
});

test("stores only encrypted provider credentials for the requested maintainer", async () => {
  const database = createDatabase({ runResults: [result({ changes: 1 })] });

  const configured = await configureAiProvider(database, 7, {
    baseUrl: "https://api.hcnsec.cn/v1/",
    model: "gpt-5.6-sol",
    apiKey: providerApiKey,
    encryptionKey
  });

  assert.deepEqual(configured, {
    baseUrl: "https://api.hcnsec.cn/v1",
    model: "gpt-5.6-sol"
  });
  const bindings = database.statements[0].bindings;
  assert.equal(bindings[0], 7);
  assert.deepEqual(bindings.slice(1, 3), ["https://api.hcnsec.cn/v1", "gpt-5.6-sol"]);
  assert.equal(bindings.includes(providerApiKey), false);
  assert.equal(bindings[3], "openai_chat");
  assert.equal(bindings[4], null);
  assert.match(bindings[5], /^[A-Za-z0-9_-]+$/);
  assert.match(bindings[6], /^[A-Za-z0-9_-]{16}$/);
  assert.equal(bindings[7], 1);
});

test("loads, reports, and clears a complete tenant-scoped provider configuration", async () => {
  const encrypted = await encryptProviderApiKey(providerApiKey, { maintainerId: 7, encryptionKey });
  const storedRow = {
    id: 1,
    priority: 1,
    label: null,
    base_url: "https://api.hcnsec.cn/v1",
    model: "gpt-5.6-sol",
    api_key_ciphertext: encrypted.ciphertext,
    api_key_nonce: encrypted.nonce,
    api_key_version: encrypted.version,
    response_format: "openai_chat",
    provider_template: null,
    enabled: 1
  };
  const database = createDatabase({
    firstResults: [storedRow, storedRow],
    runResults: [result({ changes: 1 })]
  });

  // A plain OpenAI-compatible provider with no template omits both optional fields.
  assert.deepEqual(await getAiProviderStatus(database, 7), {
    baseUrl: "https://api.hcnsec.cn/v1",
    model: "gpt-5.6-sol"
  });
  assert.deepEqual(await loadAiProviderConfig(database, 7, encryptionKey), {
    baseUrl: "https://api.hcnsec.cn/v1",
    model: "gpt-5.6-sol",
    apiKey: providerApiKey
  });
  assert.equal(await clearAiProviderConfig(database, 7), true);
  assert.deepEqual(database.statements[2].bindings, [7]);
});

test("rejects provider URLs that would expose credentials over HTTP", async () => {
  const database = createDatabase();

  await assert.rejects(
    configureAiProvider(database, 7, {
      baseUrl: "http://example.com/v1",
      model: "model",
      apiKey: providerApiKey,
      encryptionKey
    }),
    /HTTPS/
  );
});

test("creates, reads, and clears a ten-minute provider setup session", async () => {
  const now = new Date("2026-08-16T12:00:00.000Z");
  const database = createDatabase({
    firstResults: [
      {
        stage: "api_key",
        base_url: "https://api.hcnsec.cn/v1",
        model: "gpt-5.6-sol",
        intent: "replace_primary",
        expires_at: "2026-08-16T12:10:00.000Z"
      }
    ],
    runResults: [result({ changes: 1 }), result({ changes: 1 })]
  });

  assert.deepEqual(
    await createAiProviderSetup(
      database,
      7,
      { baseUrl: "https://api.hcnsec.cn/v1/", model: "gpt-5.6-sol" },
      now
    ),
    {
      stage: "api_key",
      baseUrl: "https://api.hcnsec.cn/v1",
      model: "gpt-5.6-sol",
      intent: "replace_primary",
      expiresAt: "2026-08-16T12:10:00.000Z"
    }
  );
  assert.deepEqual(database.statements[0].bindings, [
    7,
    "https://api.hcnsec.cn/v1",
    "gpt-5.6-sol",
    "openai_chat",
    null,
    "replace_primary",
    "2026-08-16T12:10:00.000Z"
  ]);
  assert.deepEqual(await findActiveAiProviderSetup(database, 7, now), {
    stage: "api_key",
    baseUrl: "https://api.hcnsec.cn/v1",
    model: "gpt-5.6-sol",
    responseFormat: "openai_chat",
    templateId: null,
    intent: "replace_primary",
    expiresAt: "2026-08-16T12:10:00.000Z"
  });
  assert.deepEqual(database.statements[1].bindings, [7, "2026-08-16T12:00:00.000Z"]);
  await clearAiProviderSetup(database, 7);
  assert.deepEqual(database.statements[2].bindings, [7]);
});

test("advances a tenant-scoped custom provider setup through URL and model stages", async () => {
  const now = new Date("2026-08-16T12:00:00.000Z");
  const database = createDatabase({
    runResults: [
      result({ changes: 1 }),
      result({ changes: 1 }),
      result({ changes: 1 })
    ]
  });

  assert.deepEqual(await createCustomAiProviderSetup(database, 7, now), {
    stage: "base_url",
    baseUrl: null,
    model: null,
    intent: "replace_primary",
    expiresAt: "2026-08-16T12:10:00.000Z"
  });
  assert.deepEqual(database.statements[0].bindings, [7, "replace_primary", "2026-08-16T12:10:00.000Z"]);

  assert.equal(
    await setAiProviderSetupBaseUrl(database, 7, "https://api.example.com/v1/", now),
    "https://api.example.com/v1"
  );
  assert.deepEqual(database.statements[1].bindings, [
    "https://api.example.com/v1",
    7,
    "2026-08-16T12:00:00.000Z"
  ]);

  assert.equal(await setAiProviderSetupModel(database, 7, "model-name", now), "model-name");
  assert.deepEqual(database.statements[2].bindings, [
    "model-name",
    7,
    "2026-08-16T12:00:00.000Z"
  ]);
});

function createDatabase({ firstResults = [], runResults = [] } = {}) {
  const database = {
    statements: [],
    prepare(sql) {
      const statement = {
        sql,
        bindings: [],
        bind(...bindings) {
          this.bindings = bindings;
          return this;
        },
        async first() {
          return firstResults.shift() ?? null;
        },
        async run() {
          return runResults.shift() ?? result({ changes: 0 });
        }
      };

      database.statements.push(statement);
      return statement;
    }
  };

  return database;
}

function result({ changes = 0 } = {}) {
  return {
    success: true,
    results: [],
    meta: {
      changes,
      duration: 0,
      last_row_id: 0,
      changed_db: changes > 0,
      rows_read: 0,
      rows_written: changes,
      size_after: 0
    }
  };
}
