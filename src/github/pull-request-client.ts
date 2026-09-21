import { GitHubApiError } from "./app-auth.ts";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "MergeKeeper/2";
const MAX_GITHUB_DIFF_BYTES = 128 * 1024;
const MAX_GITHUB_PR_RESPONSE_BYTES = 512 * 1024;

export interface GitHubPullRequestDiff {
  text: string;
  truncated: boolean;
}

export interface GitHubPullRequestReviewContext {
  id: number;
  number: number;
  title: string;
  body: string | null;
  userLogin: string;
  userId: number | null;
  headSha: string;
  baseRef: string;
}

export interface GitHubOpenPullRequest {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  headSha: string;
  mergeable: boolean | null;
  /** Needed so a request scoped to one author cannot silently widen to every open PR. */
  openerHandle: string | null;
}

export async function listGitHubOpenPullRequests({
  owner,
  repository,
  token,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  token: string;
  fetcher?: typeof fetch;
}): Promise<GitHubOpenPullRequest[]> {
  assertRepositorySegment(owner, "GitHub repository owner");
  assertRepositorySegment(repository, "GitHub repository name");
  if (token.length === 0) throw new TypeError("GitHub installation token is required");

  const response = await fetcher(
    `${GITHUB_API_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/pulls?state=open&per_page=100`,
    { method: "GET", headers: { ...githubJsonHeaders(token) } }
  );
  const body = await readBoundedBody(response, MAX_GITHUB_PR_RESPONSE_BYTES);
  let payload: unknown = null;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const detail = isRecord(payload) && typeof payload.message === "string" ? ": " + payload.message : "";
    throw new GitHubApiError("GitHub open pull request list failed with " + response.status + detail, response.status, response.headers.get("x-github-request-id"));
  }
  if (!Array.isArray(payload)) {
    throw new GitHubApiError("GitHub open pull request list response was malformed", response.status, response.headers.get("x-github-request-id"));
  }
  return payload.flatMap((item) => {
    const head = isRecord(item) && isRecord(item.head) ? item.head : null;
    if (!isRecord(item) || !isPositiveSafeInteger(item.number) || typeof item.title !== "string" || typeof item.state !== "string" || typeof item.draft !== "boolean" || typeof head?.sha !== "string" || head.sha.length === 0 || (item.mergeable !== undefined && item.mergeable !== null && typeof item.mergeable !== "boolean")) return [];
    const user = isRecord(item.user) ? item.user : null;
    return [{ number: item.number, title: item.title, state: item.state, draft: item.draft, headSha: head.sha, mergeable: typeof item.mergeable === "boolean" ? item.mergeable : null, openerHandle: typeof user?.login === "string" ? user.login : null }];
  });
}

export async function getGitHubPullRequestReviewContext({
  owner,
  repository,
  pullRequestNumber,
  token,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  pullRequestNumber: number;
  token: string;
  fetcher?: typeof fetch;
}): Promise<GitHubPullRequestReviewContext> {
  assertRepositorySegment(owner, "GitHub repository owner");
  assertRepositorySegment(repository, "GitHub repository name");
  assertPositiveSafeInteger(pullRequestNumber, "GitHub pull request number");
  if (token.length === 0) throw new TypeError("GitHub installation token is required");
  const response = await fetcher(
    `${GITHUB_API_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/pulls/${pullRequestNumber}`,
    { method: "GET", headers: { ...githubJsonHeaders(token) } }
  );
  const payload = await readJsonResponse(response);
  if (!response.ok) {
    const detail = typeof payload?.message === "string" ? ": " + payload.message : "";
    throw new GitHubApiError("GitHub pull request lookup failed with " + response.status + detail, response.status, response.headers.get("x-github-request-id"));
  }
  const user = isRecord(payload?.user) ? payload.user : null;
  const head = isRecord(payload?.head) ? payload.head : null;
  const base = isRecord(payload?.base) ? payload.base : null;
  if (payload === null || !isPositiveSafeInteger(payload.id) || payload.number !== pullRequestNumber || typeof payload.title !== "string" || payload.title.length === 0 || (payload.body !== null && typeof payload.body !== "string") || typeof user?.login !== "string" || user.login.length === 0 || (user.id !== undefined && !isPositiveSafeInteger(user.id)) || typeof head?.sha !== "string" || head.sha.length === 0 || typeof base?.ref !== "string" || base.ref.length === 0) {
    throw new GitHubApiError("GitHub pull request lookup response was malformed", response.status, response.headers.get("x-github-request-id"));
  }
  return { id: payload.id, number: payload.number, title: payload.title, body: payload.body as string | null, userLogin: user.login, userId: typeof user.id === "number" ? user.id : null, headSha: head.sha, baseRef: base.ref };
}

export async function getGitHubPullRequestDiff({
  owner,
  repository,
  pullRequestNumber,
  token,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  pullRequestNumber: number;
  token: string;
  fetcher?: typeof fetch;
}): Promise<GitHubPullRequestDiff> {
  assertRepositorySegment(owner, "GitHub repository owner");
  assertRepositorySegment(repository, "GitHub repository name");
  assertPositiveSafeInteger(pullRequestNumber, "GitHub pull request number");

  if (token.length === 0) {
    throw new TypeError("GitHub installation token is required");
  }

  const response = await fetcher(
    GITHUB_API_URL +
      "/repos/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(repository) +
      "/pulls/" +
      pullRequestNumber,
    {
      method: "GET",
      headers: {
        accept: "application/vnd.github.diff",
        authorization: "Bearer " + token,
        "user-agent": GITHUB_USER_AGENT,
        "x-github-api-version": GITHUB_API_VERSION
      }
    }
  );

  if (!response.ok) {
    // GitHub hard-refuses the unified diff for very large pull requests (over ~20,000
    // lines) with a 406, independent of our own byte cap below. Treated as "too large to
    // review" like our own truncation, so it reaches the maintainer with a clear reason
    // instead of surfacing as an opaque failure that would repeat identically on retry.
    if (response.status === 406) {
      await response.body?.cancel();
      return { text: "", truncated: true };
    }

    const detail = await readErrorDetail(response);
    throw new GitHubApiError(
      "GitHub pull request diff request failed with " + response.status + detail,
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  return readBoundedDiff(response, MAX_GITHUB_DIFF_BYTES);
}

async function readBoundedDiff(
  response: Response,
  limit: number
): Promise<GitHubPullRequestDiff> {
  const declaredLength = response.headers.get("content-length");

  if (declaredLength !== null) {
    const parsedLength = Number.parseInt(declaredLength, 10);

    if (Number.isFinite(parsedLength) && parsedLength > limit) {
      await response.body?.cancel();
      return { text: "", truncated: true };
    }
  }

  if (response.body === null) {
    return { text: "", truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const chunk = await reader.read();

    if (chunk.done) {
      break;
    }

    const remaining = limit - totalBytes;

    if (chunk.value.byteLength > remaining) {
      if (remaining > 0) {
        chunks.push(chunk.value.subarray(0, remaining));
        totalBytes += remaining;
      }

      await reader.cancel();
      return { text: decodeChunks(chunks, totalBytes), truncated: true };
    }

    chunks.push(chunk.value);
    totalBytes += chunk.value.byteLength;
  }

  return { text: decodeChunks(chunks, totalBytes), truncated: false };
}

async function readErrorDetail(response: Response): Promise<string> {
  if (response.body === null) {
    return "";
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

    if (totalBytes > 64 * 1024) {
      await reader.cancel();
      return "";
    }

    chunks.push(chunk.value);
  }

  try {
    const parsed: unknown = JSON.parse(decodeChunks(chunks, totalBytes));
    return isRecord(parsed) && typeof parsed.message === "string" ? ": " + parsed.message : "";
  } catch {
    return "";
  }
}

function decodeChunks(chunks: Uint8Array[], totalBytes: number): string {
  const body = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(body);
}

async function readJsonResponse(response: Response): Promise<Record<string, unknown> | null> {
  const body = await readBoundedBody(response, MAX_GITHUB_PR_RESPONSE_BYTES);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readBoundedBody(response: Response, limit: number): Promise<ArrayBuffer> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && Number.isFinite(Number.parseInt(declaredLength, 10)) && Number.parseInt(declaredLength, 10) > limit) {
    await response.body?.cancel();
    throw new GitHubApiError("GitHub pull request response exceeded the size limit", response.status, response.headers.get("x-github-request-id"));
  }
  if (response.body === null) return new ArrayBuffer(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    totalBytes += chunk.value.byteLength;
    if (totalBytes > limit) {
      await reader.cancel();
      throw new GitHubApiError("GitHub pull request response exceeded the size limit", response.status, response.headers.get("x-github-request-id"));
    }
    chunks.push(chunk.value);
  }
  const encoded = new TextEncoder().encode(decodeChunks(chunks, totalBytes));
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
}

function assertRepositorySegment(value: string, label: string): void {
  if (value.length === 0 || value.includes("/") || /\s/.test(value)) {
    throw new TypeError(label + " must be a non-empty path segment");
  }
}

function githubJsonHeaders(token: string): Record<string, string> {
  return { accept: "application/vnd.github+json", authorization: "Bearer " + token, "user-agent": GITHUB_USER_AGENT, "x-github-api-version": GITHUB_API_VERSION };
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(label + " must be a positive integer");
  }
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
