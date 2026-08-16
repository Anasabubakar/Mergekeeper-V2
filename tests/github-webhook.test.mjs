import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { handleGitHubWebhook } from "../src/github/webhook.ts";

const secret = "test-webhook-secret-with-enough-entropy";
const payload = JSON.stringify({
  action: "opened",
  installation: { id: 154187830 },
  repository: { full_name: "K1NGD4VID/Mergekeeper-V2" }
});

test("accepts a valid signed GitHub event", async () => {
  const response = await handleGitHubWebhook(createRequest(payload), {
    GITHUB_WEBHOOK_SECRET: secret
  });

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    delivery: "delivery-123",
    event: "pull_request",
    handled: true
  });
});

test("rejects a request with an invalid signature", async () => {
  const request = createRequest(payload, { "x-hub-signature-256": `sha256=${"0".repeat(64)}` });
  const response = await handleGitHubWebhook(request, { GITHUB_WEBHOOK_SECRET: secret });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_signature" });
});

test("rejects invalid JSON after the signature is verified", async () => {
  const response = await handleGitHubWebhook(createRequest("not-json"), {
    GITHUB_WEBHOOK_SECRET: secret
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_json" });
});

test("rejects oversized payloads before reading the body", async () => {
  const response = await handleGitHubWebhook(
    createRequest(payload, { "content-length": String(25 * 1024 * 1024 + 1) }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "payload_too_large" });
});

test("accepts but marks an unsubscribed event as unhandled", async () => {
  const response = await handleGitHubWebhook(
    createRequest(payload, { "x-github-event": "branch_protection_rule" }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );

  assert.equal(response.status, 202);
  assert.equal((await response.json()).handled, false);
});

test("requires POST requests with GitHub delivery headers", async () => {
  const methodResponse = await handleGitHubWebhook(
    new Request("https://example.com/webhooks/github", { method: "GET" }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );
  assert.equal(methodResponse.status, 405);
  assert.equal(methodResponse.headers.get("allow"), "POST");

  const headersResponse = await handleGitHubWebhook(
    new Request("https://example.com/webhooks/github", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload
    }),
    { GITHUB_WEBHOOK_SECRET: secret }
  );
  assert.equal(headersResponse.status, 400);
});

function createRequest(body, overrides = {}) {
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  const headers = {
    "content-type": "application/json",
    "x-github-delivery": "delivery-123",
    "x-github-event": "pull_request",
    "x-hub-signature-256": `sha256=${signature}`,
    ...overrides
  };

  return new Request("https://example.com/webhooks/github", {
    method: "POST",
    headers,
    body
  });
}
