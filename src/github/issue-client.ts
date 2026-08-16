import { GitHubApiError } from "./app-auth.ts";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "MergeKeeper/2";
const MAX_GITHUB_ISSUE_RESPONSE_BYTES = 512 * 1024;

export interface GitHubIssue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  htmlUrl: string;
}

export async function getGitHubIssue({
  owner,
  repository,
  issueNumber,
  token,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  issueNumber: number;
  token: string;
  fetcher?: typeof fetch;
}): Promise<GitHubIssue | null> {
  assertRepositorySegment(owner, "GitHub repository owner");
  assertRepositorySegment(repository, "GitHub repository name");
  assertPositiveSafeInteger(issueNumber, "GitHub issue number");

  if (token.length === 0) {
    throw new TypeError("GitHub installation token is required");
  }

  const response = await fetcher(
    GITHUB_API_URL +
      "/repos/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(repository) +
      "/issues/" +
      issueNumber,
    {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: "Bearer " + token,
        "user-agent": GITHUB_USER_AGENT,
        "x-github-api-version": GITHUB_API_VERSION
      }
    }
  );
  const payload = await readJsonResponse(response);

  if (!response.ok) {
    const detail = typeof payload?.message === "string" ? ": " + payload.message : "";
    throw new GitHubApiError(
      "GitHub issue lookup failed with " + response.status + detail,
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  if (payload !== null && Object.hasOwn(payload, "pull_request")) {
    return null;
  }

  if (
    payload === null ||
    !isPositiveSafeInteger(payload.id) ||
    payload.number !== issueNumber ||
    typeof payload.title !== "string" ||
    payload.title.length === 0 ||
    (payload.body !== null && typeof payload.body !== "string") ||
    typeof payload.state !== "string" ||
    payload.state.length === 0 ||
    typeof payload.html_url !== "string" ||
    payload.html_url.length === 0
  ) {
    throw new GitHubApiError(
      "GitHub issue lookup response was malformed",
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  return {
    id: payload.id,
    number: payload.number,
    title: payload.title,
    body: payload.body,
    state: payload.state,
    htmlUrl: payload.html_url
  };
}

async function readJsonResponse(response: Response): Promise<Record<string, unknown> | null> {
  const body = await readBoundedBody(response, MAX_GITHUB_ISSUE_RESPONSE_BYTES);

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
        "GitHub issue response exceeded the size limit",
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
        "GitHub issue response exceeded the size limit",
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

function assertRepositorySegment(value: string, label: string): void {
  if (value.length === 0 || value.includes("/") || /\s/.test(value)) {
    throw new TypeError(label + " must be a non-empty path segment");
  }
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!isPositiveSafeInteger(value)) {
    throw new TypeError(label + " must be a positive integer");
  }
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
