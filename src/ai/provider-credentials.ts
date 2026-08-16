import { Buffer } from "node:buffer";

export const AI_PROVIDER_KEY_VERSION = 1;

const ENCRYPTION_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const AUTHENTICATION_TAG_BYTES = 16;

export interface EncryptedProviderApiKey {
  ciphertext: string;
  nonce: string;
  version: number;
}

export interface ProviderApiKeyCryptoInput {
  maintainerId: number;
  encryptionKey: string;
}

export async function encryptProviderApiKey(
  apiKey: string,
  input: ProviderApiKeyCryptoInput
): Promise<EncryptedProviderApiKey> {
  assertApiKey(apiKey);
  const maintainerId = assertMaintainerId(input.maintainerId);
  const cryptoKey = await importEncryptionKey(input.encryptionKey);
  const nonce = new Uint8Array(NONCE_BYTES);
  crypto.getRandomValues(nonce);

  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: nonce,
      additionalData: associatedData(maintainerId),
      tagLength: 128
    },
    cryptoKey,
    new TextEncoder().encode(apiKey)
  );

  return {
    ciphertext: Buffer.from(new Uint8Array(ciphertext)).toString("base64url"),
    nonce: Buffer.from(nonce).toString("base64url"),
    version: AI_PROVIDER_KEY_VERSION
  };
}

export async function decryptProviderApiKey(
  encrypted: EncryptedProviderApiKey,
  input: ProviderApiKeyCryptoInput
): Promise<string> {
  const maintainerId = assertMaintainerId(input.maintainerId);
  const cryptoKey = await importEncryptionKey(input.encryptionKey);

  if (encrypted.version !== AI_PROVIDER_KEY_VERSION) {
    throw new TypeError("Unsupported provider API key encryption version");
  }

  const nonce = decodeBase64Url(encrypted.nonce, "Provider API key nonce");
  const ciphertext = decodeBase64Url(encrypted.ciphertext, "Provider API key ciphertext");

  if (nonce.byteLength !== NONCE_BYTES) {
    throw new TypeError("Provider API key nonce must be 12 bytes");
  }

  if (ciphertext.byteLength <= AUTHENTICATION_TAG_BYTES) {
    throw new TypeError("Provider API key ciphertext is invalid");
  }

  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: associatedData(maintainerId),
        tagLength: 128
      },
      cryptoKey,
      ciphertext
    );
    const apiKey = new TextDecoder().decode(plaintext);
    assertApiKey(apiKey);
    return apiKey;
  } catch (error) {
    if (error instanceof TypeError) {
      throw error;
    }

    throw new Error("Provider API key could not be decrypted");
  }
}

async function importEncryptionKey(value: string): Promise<CryptoKey> {
  const bytes = decodeBase64Url(value, "AI configuration encryption key");

  if (bytes.byteLength !== ENCRYPTION_KEY_BYTES) {
    throw new TypeError("AI configuration encryption key must be 32 bytes");
  }

  return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function associatedData(maintainerId: number): Uint8Array {
  return new TextEncoder().encode(
    `MergeKeeper/v2/maintainer/${maintainerId}/ai-provider-key/${AI_PROVIDER_KEY_VERSION}`
  );
}

function decodeBase64Url(value: string, label: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new TypeError(`${label} must be base64url encoded`);
  }

  const bytes = Buffer.from(value, "base64url");

  if (bytes.byteLength === 0 || bytes.toString("base64url") !== value) {
    throw new TypeError(`${label} must be base64url encoded`);
  }

  return new Uint8Array(bytes);
}

function assertApiKey(value: string): void {
  if (value.length === 0 || value.length > 4096 || /[\u0000-\u001f\u007f\s]/.test(value)) {
    throw new TypeError("Provider API key must be a non-empty single-line token");
  }
}

function assertMaintainerId(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError("Maintainer ID must be a positive integer");
  }

  return value;
}
