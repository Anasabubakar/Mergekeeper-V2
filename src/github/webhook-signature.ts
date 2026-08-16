const SIGNATURE_PREFIX = "sha256=";
const SHA256_HEX_LENGTH = 64;

type VerifyGitHubWebhookSignatureInput = {
  payload: ArrayBuffer;
  secret: string;
  signature: string | null;
};

export async function verifyGitHubWebhookSignature({
  payload,
  secret,
  signature
}: VerifyGitHubWebhookSignatureInput): Promise<boolean> {
  const signatureBytes = decodeSignature(signature);

  if (signatureBytes === null) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );

  return crypto.subtle.verify("HMAC", key, signatureBytes, payload);
}

function decodeSignature(signature: string | null): Uint8Array<ArrayBuffer> | null {
  if (signature === null || !signature.startsWith(SIGNATURE_PREFIX)) {
    return null;
  }

  const hex = signature.slice(SIGNATURE_PREFIX.length);

  if (hex.length !== SHA256_HEX_LENGTH || !/^[0-9a-f]+$/.test(hex)) {
    return null;
  }

  const bytes = new Uint8Array(SHA256_HEX_LENGTH / 2);

  for (let index = 0; index < hex.length; index += 2) {
    bytes[index / 2] = Number.parseInt(hex.slice(index, index + 2), 16);
  }

  return bytes;
}
