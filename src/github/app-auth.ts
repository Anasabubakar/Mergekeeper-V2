import { Buffer } from "node:buffer";
import { sign } from "node:crypto";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "MergeKeeper/2";
const JWT_CLOCK_DRIFT_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 10 * 60;
const MAX_GITHUB_RESPONSE_BYTES = 256 * 1024;

type CreateGitHubAppJwtInput = {
  appId: string;
  privateKey: string;
  now?: Date;
};

type CreateGitHubInstallationTokenInput = {
  appId: string;
  installationId: number;
  privateKey: string;
  fetcher?: typeof fetch;
  now?: Date;
};

type GetGitHubInstallationInput = {
  appId: string;
  installationId: number;
  privateKey: string;
  fetcher?: typeof fetch;
  now?: Date;
};

export type GitHubInstallationToken = {
  token: string;
  expiresAt: string;
};

export type GitHubInstallation = {
  id: number;
  accountId: number;
  accountLogin: string;
  accountType: string;
};

export class GitHubApiError extends Error {
  readonly status: number;
  readonly requestId: string | null;

  constructor(message: string, status: number, requestId: string | null) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.requestId = requestId;
  }
}

export function createGitHubAppJwt({
  appId,
  privateKey,
  now = new Date()
}: CreateGitHubAppJwtInput): string {
  const issuer = parseAppId(appId);
  const nowSeconds = Math.floor(now.getTime() / 1000);

  if (!Number.isFinite(nowSeconds)) {
    throw new TypeError("GitHub App JWT time must be valid");
  }

  const header = encodeBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = encodeBase64Url(
    JSON.stringify({
      iat: nowSeconds - JWT_CLOCK_DRIFT_SECONDS,
      exp: nowSeconds + JWT_LIFETIME_SECONDS,
      iss: issuer
    })
  );
  const signingInput = `${header}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(signingInput), privateKey);

  return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
}

export async function createGitHubInstallationToken({
  appId,
  installationId,
  privateKey,
  fetcher = fetch,
  now = new Date()
}: CreateGitHubInstallationTokenInput): Promise<GitHubInstallationToken> {
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new TypeError("GitHub installation ID must be a positive integer");
  }

  const appJwt = createGitHubAppJwt({ appId, privateKey, now });
  const response = await fetcher(
    `${GITHUB_API_URL}/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${appJwt}`,
        "user-agent": GITHUB_USER_AGENT,
        "x-github-api-version": GITHUB_API_VERSION
      }
    }
  );
  const payload = await readJsonResponse(response);

  if (!response.ok) {
    const detail = typeof payload?.message === "string" ? `: ${payload.message}` : "";

    throw new GitHubApiError(
      `GitHub installation token request failed with ${response.status}${detail}`,
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  if (
    payload === null ||
    typeof payload.token !== "string" ||
    payload.token.length === 0 ||
    typeof payload.expires_at !== "string" ||
    !Number.isFinite(Date.parse(payload.expires_at))
  ) {
    throw new GitHubApiError(
      "GitHub installation token response was malformed",
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  return { token: payload.token, expiresAt: payload.expires_at };
}

export async function getGitHubInstallation({
  appId,
  installationId,
  privateKey,
  fetcher = fetch,
  now = new Date()
}: GetGitHubInstallationInput): Promise<GitHubInstallation> {
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new TypeError("GitHub installation ID must be a positive integer");
  }

  const appJwt = createGitHubAppJwt({ appId, privateKey, now });
  const response = await fetcher(`${GITHUB_API_URL}/app/installations/${installationId}`, {
    method: "GET",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${appJwt}`,
      "user-agent": GITHUB_USER_AGENT,
      "x-github-api-version": GITHUB_API_VERSION
    }
  });
  const payload = await readJsonResponse(response);

  if (!response.ok) {
    const detail = typeof payload?.message === "string" ? `: ${payload.message}` : "";

    throw new GitHubApiError(
      `GitHub installation lookup failed with ${response.status}${detail}`,
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  const account = isRecord(payload?.account) ? payload.account : null;

  if (
    payload === null ||
    payload.id !== installationId ||
    account === null ||
    typeof account.id !== "number" ||
    !Number.isSafeInteger(account.id) ||
    account.id <= 0 ||
    typeof account.login !== "string" ||
    account.login.length === 0 ||
    typeof account.type !== "string" ||
    account.type.length === 0
  ) {
    throw new GitHubApiError(
      "GitHub installation lookup response was malformed",
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  return {
    id: installationId,
    accountId: account.id,
    accountLogin: account.login,
    accountType: account.type
  };
}

function parseAppId(appId: string): number {
  if (!/^[1-9][0-9]*$/.test(appId)) {
    throw new TypeError("GitHub App ID must be a positive integer");
  }

  const parsed = Number(appId);

  if (!Number.isSafeInteger(parsed)) {
    throw new TypeError("GitHub App ID must be a safe integer");
  }

  return parsed;
}

function encodeBase64Url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

async function readJsonResponse(response: Response): Promise<Record<string, unknown> | null> {
  const body = await readBoundedBody(response, MAX_GITHUB_RESPONSE_BYTES);

  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readBoundedBody(response: Response, limit: number): Promise<ArrayBuffer> {
  const declaredLength = response.headers.get("content-length");

  if (declaredLength !== null) {
    const parsedLength = Number.parseInt(declaredLength, 10);

    if (Number.isFinite(parsedLength) && parsedLength > limit) {
      await response.body?.cancel();
      throw new GitHubApiError(
        "GitHub API response exceeded the size limit",
        response.status,
        response.headers.get("x-github-request-id")
      );
    }
  }

  if (response.body === null) {
    return new ArrayBuffer(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const chunk = await reader.read();

    if (chunk.done) {
      break;
    }

    totalBytes += chunk.value.byteLength;

    if (totalBytes > limit) {
      await reader.cancel();
      throw new GitHubApiError(
        "GitHub API response exceeded the size limit",
        response.status,
        response.headers.get("x-github-request-id")
      );
    }

    chunks.push(chunk.value);
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body.buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
