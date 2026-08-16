import assert from "node:assert/strict";
import test from "node:test";

import { verifyGitHubWebhookSignature } from "../src/github/webhook-signature.ts";

const encoder = new TextEncoder();
const payload = encoder.encode("Hello, World!").buffer;
const secret = "It's a Secret to Everybody";
const signature = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

test("accepts GitHub's published HMAC-SHA256 test vector", async () => {
  assert.equal(await verifyGitHubWebhookSignature({ payload, secret, signature }), true);
});

test("rejects a signature generated with a different secret", async () => {
  assert.equal(
    await verifyGitHubWebhookSignature({ payload, secret: "different-secret", signature }),
    false
  );
});

test("rejects missing and malformed signature headers", async () => {
  const malformedSignatures = [
    null,
    "",
    "sha1=757107ea0eb2509fc211221cce984b8a37570b6d7",
    "sha256=not-hex",
    `sha256=${"a".repeat(63)}`
  ];

  for (const malformedSignature of malformedSignatures) {
    assert.equal(
      await verifyGitHubWebhookSignature({
        payload,
        secret,
        signature: malformedSignature
      }),
      false
    );
  }
});
