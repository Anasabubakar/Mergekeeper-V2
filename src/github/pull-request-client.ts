import { GitHubApiError } from "./app-auth.ts";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "MergeKeeper/2";
const MAX_GITHUB_DIFF_BYTES = 128 * 1024;

export interface GitHubPullRequestDiff {
  text: string;
  truncated: boolean;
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

function assertRepositorySegment(value: string, label: string): void {
  if (value.length === 0 || value.includes("/") || /\s/.test(value)) {
    throw new TypeError(label + " must be a non-empty path segment");
  }
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(label + " must be a positive integer");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
