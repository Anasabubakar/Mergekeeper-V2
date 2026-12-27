import { requireWritePermission } from "../review/oss-policy.ts";
import { GitHubApiError } from "./app-auth.ts";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "MergeKeeper/2";
const MAX_GITHUB_MERGE_RESPONSE_BYTES = 256 * 1024;

export type GitHubMergeMethod = "squash" | "merge";

export interface GitHubPullRequestState {
  state: string;
  draft: boolean;
  headSha: string;
  mergeable: boolean | null;
  baseRef?: string;
  mergeableState?: string;
}

export interface GitHubMergeResult {
  merged: boolean;
  message: string;
  sha: string | null;
}

export interface GitHubCloseResult {
  state: "closed";
  htmlUrl: string;
}

export async function getGitHubPullRequestState({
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
}): Promise<GitHubPullRequestState> {
  assertCommonInput(owner, repository, pullRequestNumber, token);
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
      headers: githubHeaders(token)
    }
  );
  const payload = await readGitHubJson(response, "pull request state");
  const head = isRecord(payload.head) ? payload.head : null;
  const base = isRecord(payload.base) ? payload.base : null;

  if (
    typeof payload.state !== "string" ||
    payload.state.length === 0 ||
    typeof payload.draft !== "boolean" ||
    head === null ||
    typeof head.sha !== "string" ||
    head.sha.length === 0 ||
    (payload.mergeable !== null && typeof payload.mergeable !== "boolean")
  ) {
    throw new GitHubApiError(
      "GitHub pull request state response was malformed",
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  return {
    state: payload.state,
    draft: payload.draft,
    headSha: head.sha,
    mergeable: payload.mergeable,
    ...(typeof base?.ref === "string" && base.ref.length > 0 ? { baseRef: base.ref } : {}),
    ...(typeof payload.mergeable_state === "string" && payload.mergeable_state.length > 0
      ? { mergeableState: payload.mergeable_state }
      : {})
  };
}

export async function updateGitHubPullRequestBranch({
  owner,
  repository,
  pullRequestNumber,
  token,
  expectedHeadSha,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  pullRequestNumber: number;
  token: string;
  expectedHeadSha: string;
  fetcher?: typeof fetch;
}): Promise<{ message: string }> {
  assertCommonInput(owner, repository, pullRequestNumber, token);
  requireWritePermission(owner);

  if (expectedHeadSha.length === 0 || /\s/.test(expectedHeadSha)) {
    throw new TypeError("GitHub expected head SHA must be a non-empty token");
  }

  const response = await fetcher(
    GITHUB_API_URL +
      "/repos/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(repository) +
      "/pulls/" +
      pullRequestNumber +
      "/update-branch",
    {
      method: "PUT",
      headers: {
        ...githubHeaders(token),
        "content-type": "application/json"
      },
      body: JSON.stringify({ expected_head_sha: expectedHeadSha })
    }
  );
  const payload = await readGitHubJson(response, "pull request branch update");

  return {
    message: typeof payload.message === "string" ? payload.message : "Branch update was requested."
  };
}

export async function mergeGitHubPullRequest({
  owner,
  repository,
  pullRequestNumber,
  token,
  headSha,
  mergeMethod,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  pullRequestNumber: number;
  token: string;
  headSha: string;
  mergeMethod: GitHubMergeMethod;
  fetcher?: typeof fetch;
}): Promise<GitHubMergeResult> {
  assertCommonInput(owner, repository, pullRequestNumber, token);
  requireWritePermission(owner);

  if (headSha.length === 0 || /\s/.test(headSha)) {
    throw new TypeError("GitHub reviewed head SHA must be a non-empty token");
  }

  if (mergeMethod !== "squash" && mergeMethod !== "merge") {
    throw new TypeError("GitHub merge method must be squash or merge");
  }

  const response = await fetcher(
    GITHUB_API_URL +
      "/repos/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(repository) +
      "/pulls/" +
      pullRequestNumber +
      "/merge",
    {
      method: "PUT",
      headers: {
        ...githubHeaders(token),
        "content-type": "application/json"
      },
      body: JSON.stringify({ sha: headSha, merge_method: mergeMethod })
    }
  );
  const payload = await readGitHubJson(response, "pull request merge");

  if (
    typeof payload.merged !== "boolean" ||
    typeof payload.message !== "string" ||
    (payload.sha !== null && typeof payload.sha !== "string")
  ) {
    throw new GitHubApiError(
      "GitHub pull request merge response was malformed",
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  return {
    merged: payload.merged,
    message: payload.message,
    sha: typeof payload.sha === "string" ? payload.sha : null
  };
}

export async function closeGitHubPullRequest({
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
}): Promise<GitHubCloseResult> {
  assertCommonInput(owner, repository, pullRequestNumber, token);
  requireWritePermission(owner);

  const response = await fetcher(
    GITHUB_API_URL +
      "/repos/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(repository) +
      "/pulls/" +
      pullRequestNumber,
    {
      method: "PATCH",
      headers: {
        ...githubHeaders(token),
        "content-type": "application/json"
      },
      body: JSON.stringify({ state: "closed" })
    }
  );
  const payload = await readGitHubJson(response, "pull request close");

  if (
    payload.state !== "closed" ||
    typeof payload.html_url !== "string" ||
    payload.html_url.length === 0
  ) {
    throw new GitHubApiError(
      "GitHub pull request close response was malformed",
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  return { state: "closed", htmlUrl: payload.html_url };
}

async function readGitHubJson(
  response: Response,
  operation: string
): Promise<Record<string, unknown>> {
  const body = await readBoundedBody(response, MAX_GITHUB_MERGE_RESPONSE_BYTES);
  let payload: Record<string, unknown> | null = null;

  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    payload = isRecord(parsed) ? parsed : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const detail = typeof payload?.message === "string" ? ": " + payload.message : "";
    throw new GitHubApiError(
      "GitHub " + operation + " request failed with " + response.status + detail,
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  if (payload === null) {
    throw new GitHubApiError(
      "GitHub " + operation + " response was malformed",
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  return payload;
}

async function readBoundedBody(response: Response, limit: number): Promise<ArrayBuffer> {
  const declaredLength = response.headers.get("content-length");

  if (declaredLength !== null) {
    const parsedLength = Number.parseInt(declaredLength, 10);

    if (Number.isFinite(parsedLength) && parsedLength > limit) {
      await response.body?.cancel();
      throw new GitHubApiError(
        "GitHub merge response exceeded the size limit",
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
        "GitHub merge response exceeded the size limit",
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

function githubHeaders(token: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    authorization: "Bearer " + token,
    "user-agent": GITHUB_USER_AGENT,
    "x-github-api-version": GITHUB_API_VERSION
  };
}

function assertCommonInput(
  owner: string,
  repository: string,
  pullRequestNumber: number,
  token: string
): void {
  assertRepositorySegment(owner, "GitHub repository owner");
  assertRepositorySegment(repository, "GitHub repository name");

  if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) {
    throw new TypeError("GitHub pull request number must be a positive integer");
  }

  if (token.length === 0) {
    throw new TypeError("GitHub installation token is required");
  }
}

function assertRepositorySegment(value: string, label: string): void {
  if (value.length === 0 || value.includes("/") || /\s/.test(value)) {
    throw new TypeError(label + " must be a non-empty path segment");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
