import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";

import {
  createGitHubAppJwt,
  createGitHubInstallationToken,
  getGitHubInstallation,
  GitHubApiError
} from "../src/github/app-auth.ts";

const appId = "4355710";
const installationId = 154187830;
const now = new Date("2026-08-16T12:00:00.000Z");
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs1" },
  publicKeyEncoding: { format: "pem", type: "spki" }
});

test("creates an RS256 GitHub App JWT with the required claims", () => {
  const jwt = createGitHubAppJwt({ appId, privateKey, now });
  const [encodedHeader, encodedPayload, encodedSignature] = jwt.split(".");

  assert.deepEqual(decodeJwtPart(encodedHeader), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(decodeJwtPart(encodedPayload), {
    iat: 1786881540,
    exp: 1786882200,
    iss: 4355710
  });
  assert.equal(
    verify(
      "RSA-SHA256",
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      publicKey,
      Buffer.from(encodedSignature, "base64url")
    ),
    true
  );
});

test("rejects invalid GitHub App and installation IDs", async () => {
  assert.throws(
    () => createGitHubAppJwt({ appId: "not-an-id", privateKey, now }),
    /positive integer/
  );
  await assert.rejects(
    createGitHubInstallationToken({ appId, installationId: 0, privateKey, now }),
    /positive integer/
  );
});

test("exchanges an app JWT for an installation access token", async () => {
  let capturedRequest;
  const fetcher = async (input, init) => {
    capturedRequest = new Request(input, init);
    return Response.json(
      {
        token: "ghs_4355710_example-token",
        expires_at: "2026-08-16T13:00:00Z"
      },
      { status: 201 }
    );
  };

  const result = await createGitHubInstallationToken({
    appId,
    installationId,
    privateKey,
    fetcher,
    now
  });

  assert.deepEqual(result, {
    token: "ghs_4355710_example-token",
    expiresAt: "2026-08-16T13:00:00Z"
  });
  assert.equal(
    capturedRequest.url,
    `https://api.github.com/app/installations/${installationId}/access_tokens`
  );
  assert.equal(capturedRequest.method, "POST");
  assert.equal(capturedRequest.headers.get("accept"), "application/vnd.github+json");
  assert.equal(capturedRequest.headers.get("user-agent"), "MergeKeeper/2");
  assert.equal(capturedRequest.headers.get("x-github-api-version"), "2026-03-10");

  const authorization = capturedRequest.headers.get("authorization");
  assert.match(authorization, /^Bearer /);
  assert.equal(authorization.includes(privateKey), false);
});

test("surfaces GitHub API failures without treating them as tokens", async () => {
  const fetcher = async () =>
    Response.json(
      { message: "Installation not found" },
      { status: 404, headers: { "x-github-request-id": "request-123" } }
    );

  await assert.rejects(
    createGitHubInstallationToken({ appId, installationId, privateKey, fetcher, now }),
    (error) => {
      assert.equal(error instanceof GitHubApiError, true);
      assert.equal(error.status, 404);
      assert.equal(error.requestId, "request-123");
      assert.match(error.message, /Installation not found/);
      return true;
    }
  );
});

test("rejects malformed successful responses", async () => {
  const fetcher = async () => Response.json({ token: "missing-expiry" }, { status: 201 });

  await assert.rejects(
    createGitHubInstallationToken({ appId, installationId, privateKey, fetcher, now }),
    /response was malformed/
  );
});

test("authenticates and reads a GitHub App installation", async () => {
  let capturedRequest;
  const fetcher = async (input, init) => {
    capturedRequest = new Request(input, init);
    return Response.json({
      id: installationId,
      account: {
        id: 123456,
        login: "K1NGD4VID",
        type: "User"
      }
    });
  };

  const result = await getGitHubInstallation({
    appId,
    installationId,
    privateKey,
    fetcher,
    now
  });

  assert.deepEqual(result, {
    id: installationId,
    accountId: 123456,
    accountLogin: "K1NGD4VID",
    accountType: "User"
  });
  assert.equal(capturedRequest.method, "GET");
  assert.equal(capturedRequest.url, `https://api.github.com/app/installations/${installationId}`);
  assert.match(capturedRequest.headers.get("authorization"), /^Bearer /);
});

test("rejects an installation lookup not owned by the GitHub App", async () => {
  const fetcher = async () =>
    Response.json(
      { message: "Not Found" },
      { status: 404, headers: { "x-github-request-id": "request-installation" } }
    );

  await assert.rejects(
    getGitHubInstallation({ appId, installationId, privateKey, fetcher, now }),
    (error) => {
      assert.equal(error instanceof GitHubApiError, true);
      assert.equal(error.status, 404);
      assert.equal(error.requestId, "request-installation");
      return true;
    }
  );
});

function decodeJwtPart(value) {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}
