import { requireWritePermission } from "../review/oss-policy.ts";
import { GitHubApiError } from "./app-auth.ts";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "MergeKeeper/2";
const MAX_GITHUB_WRITE_RESPONSE_BYTES = 256 * 1024;

export type GitHubReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

export interface GitHubReviewSubmission {
  id: number;
  state: string;
  htmlUrl: string;
}

export interface GitHubIssueComment {
  id: number;
  htmlUrl: string;
}

export interface GitHubIssueCommentUpsert extends GitHubIssueComment {
  action: "created" | "updated" | "unchanged";
}

export async function upsertGitHubIssueComment({
  owner,
  repository,
  issueNumber,
  token,
  body,
  marker,
  legacyPrefixes = [],
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  issueNumber: number;
  token: string;
  body: string;
  marker: string;
  legacyPrefixes?: string[];
  fetcher?: typeof fetch;
}): Promise<GitHubIssueCommentUpsert> {
  assertCommonInput(owner, repository, issueNumber, token);
  assertBody(body);
  if (marker.trim().length === 0 || marker.length > 200) {
    throw new TypeError("GitHub issue comment marker is required");
  }

  const comments = await listGitHubIssueComments({ owner, repository, issueNumber, token, fetcher });

  const matches = findMarkedComments(comments, marker, legacyPrefixes);
  if (matches.length > 0) {
    const canonical = matches[0];
    let result: GitHubIssueCommentUpsert;
    if (canonical.body === body) {
      result = { id: canonical.id, htmlUrl: canonical.htmlUrl, action: "unchanged" };
    } else {
      const updated = await updateGitHubIssueComment({
        owner,
        repository,
        commentId: canonical.id,
        token,
        body,
        fetcher
      });
      result = { ...updated, action: "updated" };
    }
    await deleteDuplicateComments({ owner, repository, token, comments: matches.slice(1), fetcher });
    return result;
  }

  const created = await createGitHubIssueComment({ owner, repository, issueNumber, token, body, fetcher });
  // Distinct webhook deliveries can pass the initial GET concurrently. Reconcile
  // after creation so a later invocation removes any comments created by that race.
  try {
    const refreshed = findMarkedComments(
      await listGitHubIssueComments({ owner, repository, issueNumber, token, fetcher }),
      marker,
      legacyPrefixes
    );
    const canonical = refreshed[0];
    if (canonical !== undefined && canonical.id !== created.id) {
      await deleteDuplicateComments({ owner, repository, token, comments: refreshed.filter((comment) => comment.id !== canonical.id), fetcher });
      return { id: canonical.id, htmlUrl: canonical.htmlUrl, action: "updated" };
    }
  } catch {
    // The comment itself was created successfully; cleanup is best effort.
  }
  return { ...created, action: "created" };
}

interface GitHubIssueCommentRecord extends GitHubIssueComment {
  body: string;
}

function findMarkedComments(comments: GitHubIssueCommentRecord[], marker: string, legacyPrefixes: string[]): GitHubIssueCommentRecord[] {
  return comments
    .filter((comment) => comment.body.includes(marker) || legacyPrefixes.some((prefix) => comment.body.startsWith(prefix)))
    .sort((left, right) => left.id - right.id);
}

async function deleteDuplicateComments({ owner, repository, token, comments, fetcher }: { owner: string; repository: string; token: string; comments: GitHubIssueCommentRecord[]; fetcher: typeof fetch }): Promise<void> {
  for (const comment of comments) {
    try {
      await callGitHubRequest({
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/issues/comments/${comment.id}`,
        token,
        method: "DELETE",
        operation: "duplicate issue comment delete",
        fetcher
      });
    } catch {
      // Duplicate cleanup must not turn an otherwise successful review into a failure.
    }
  }
}

async function listGitHubIssueComments({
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
}): Promise<GitHubIssueCommentRecord[]> {
  const payload = await callGitHubRequest({
    path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/issues/${issueNumber}/comments?per_page=100`,
    token,
    method: "GET",
    operation: "issue comment list",
    fetcher
  });
  if (!Array.isArray(payload)) {
    throw new GitHubApiError("GitHub issue comment list response was malformed", 200, null);
  }
  return payload.flatMap((item) => {
    if (!isRecord(item) || !isPositiveSafeInteger(item.id) || typeof item.body !== "string" || typeof item.html_url !== "string" || item.html_url.length === 0) return [];
    return [{ id: item.id, htmlUrl: item.html_url, body: item.body }];
  });
}

async function updateGitHubIssueComment({
  owner,
  repository,
  commentId,
  token,
  body,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  commentId: number;
  token: string;
  body: string;
  fetcher?: typeof fetch;
}): Promise<GitHubIssueComment> {
  const payload = await callGitHubRequest({
    path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/issues/comments/${commentId}`,
    token,
    method: "PATCH",
    body: { body },
    operation: "issue comment update",
    fetcher
  });
  if (!isRecord(payload) || !isPositiveSafeInteger(payload.id) || typeof payload.html_url !== "string" || payload.html_url.length === 0) {
    throw new GitHubApiError("GitHub issue comment update response was malformed", 200, null);
  }
  return { id: payload.id, htmlUrl: payload.html_url };
}

export async function createGitHubPullRequestReview({
  owner,
  repository,
  pullRequestNumber,
  token,
  event,
  body,
  commitId,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  pullRequestNumber: number;
  token: string;
  event: GitHubReviewEvent;
  body: string;
  commitId?: string;
  fetcher?: typeof fetch;
}): Promise<GitHubReviewSubmission> {
  assertCommonInput(owner, repository, pullRequestNumber, token);
  if (event !== "COMMENT") requireWritePermission(owner);
  assertBody(body);

  if (commitId !== undefined && commitId.length === 0) {
    throw new TypeError("GitHub review commit ID must not be empty");
  }

  const payload = await callGitHubJson({
    path:
      "/repos/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(repository) +
      "/pulls/" +
      pullRequestNumber +
      "/reviews",
    token,
    body: {
      body,
      event,
      ...(commitId === undefined ? {} : { commit_id: commitId })
    },
    operation: "pull request review",
    fetcher
  });

  if (
    !isPositiveSafeInteger(payload.id) ||
    typeof payload.state !== "string" ||
    payload.state.length === 0 ||
    typeof payload.html_url !== "string" ||
    payload.html_url.length === 0
  ) {
    throw new GitHubApiError("GitHub pull request review response was malformed", 200, null);
  }

  return {
    id: payload.id,
    state: payload.state,
    htmlUrl: payload.html_url
  };
}

export async function createGitHubIssueComment({
  owner,
  repository,
  issueNumber,
  token,
  body,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  issueNumber: number;
  token: string;
  body: string;
  fetcher?: typeof fetch;
}): Promise<GitHubIssueComment> {
  assertCommonInput(owner, repository, issueNumber, token);
  assertBody(body);

  const payload = await callGitHubJson({
    path:
      "/repos/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(repository) +
      "/issues/" +
      issueNumber +
      "/comments",
    token,
    body: { body },
    operation: "issue comment",
    fetcher
  });

  if (
    !isPositiveSafeInteger(payload.id) ||
    typeof payload.html_url !== "string" ||
    payload.html_url.length === 0
  ) {
    throw new GitHubApiError("GitHub issue comment response was malformed", 200, null);
  }

  return { id: payload.id, htmlUrl: payload.html_url };
}

async function callGitHubJson({
  path,
  token,
  body,
  operation,
  fetcher
}: {
  path: string;
  token: string;
  body: Record<string, unknown>;
  operation: string;
  fetcher: typeof fetch;
}): Promise<Record<string, unknown>> {
  const response = await fetcher(GITHUB_API_URL + path, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      authorization: "Bearer " + token,
      "content-type": "application/json",
      "user-agent": GITHUB_USER_AGENT,
      "x-github-api-version": GITHUB_API_VERSION
    },
    body: JSON.stringify(body)
  });
  const payload = await readJsonResponse(response);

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

async function callGitHubRequest({
  path,
  token,
  method,
  body,
  operation,
  fetcher
}: {
  path: string;
  token: string;
  method: "GET" | "PATCH" | "DELETE";
  body?: Record<string, unknown>;
  operation: string;
  fetcher: typeof fetch;
}): Promise<unknown> {
  const response = await fetcher(GITHUB_API_URL + path, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: "Bearer " + token,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      "user-agent": GITHUB_USER_AGENT,
      "x-github-api-version": GITHUB_API_VERSION
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const raw = await readBoundedBody(response, MAX_GITHUB_WRITE_RESPONSE_BYTES);
  let payload: unknown = null;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const detail = isRecord(payload) && typeof payload.message === "string" ? ": " + payload.message : "";
    throw new GitHubApiError(
      "GitHub " + operation + " request failed with " + response.status + detail,
      response.status,
      response.headers.get("x-github-request-id")
    );
  }
  if (response.status === 204) return null;
  if (payload === null) {
    throw new GitHubApiError(
      "GitHub " + operation + " response was malformed",
      response.status,
      response.headers.get("x-github-request-id")
    );
  }
  return payload;
}

async function readJsonResponse(response: Response): Promise<Record<string, unknown> | null> {
  const body = await readBoundedBody(response, MAX_GITHUB_WRITE_RESPONSE_BYTES);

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
        "GitHub write response exceeded the size limit",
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
        "GitHub write response exceeded the size limit",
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

function assertCommonInput(
  owner: string,
  repository: string,
  number: number,
  token: string
): void {
  assertRepositorySegment(owner, "GitHub repository owner");
  assertRepositorySegment(repository, "GitHub repository name");

  if (!isPositiveSafeInteger(number)) {
    throw new TypeError("GitHub issue or pull request number must be a positive integer");
  }

  if (token.length === 0) {
    throw new TypeError("GitHub installation token is required");
  }
}

function assertBody(body: string): void {
  if (body.trim().length === 0 || body.length > 65_536) {
    throw new TypeError("GitHub review body must be between 1 and 65536 characters");
  }
}

function assertRepositorySegment(value: string, label: string): void {
  if (value.length === 0 || value.includes("/") || /\s/.test(value)) {
    throw new TypeError(label + " must be a non-empty path segment");
  }
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
