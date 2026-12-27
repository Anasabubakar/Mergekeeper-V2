import { usesOssPolicy } from "../review/oss-policy.ts";
import { GitHubApiError } from "./app-auth.ts";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "MergeKeeper/2";
const MAX_GITHUB_CI_RESPONSE_BYTES = 512 * 1024;
const PASSING_CHECK_CONCLUSIONS = new Set(["neutral", "skipped", "success"]);

export type GitHubCiState = "passing" | "pending" | "failing" | "missing";

export interface GitHubCiStatus {
  state: GitHubCiState;
  checkCount: number;
  ignoredFailures?: string[];
  failures?: GitHubCiFailure[];
}

export interface GitHubCiFailure {
  name: string;
  detailsUrl?: string;
}

export async function getGitHubCiStatus({
  owner,
  repository,
  ref,
  token,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  ref: string;
  token: string;
  fetcher?: typeof fetch;
}): Promise<GitHubCiStatus> {
  assertRepositorySegment(owner, "GitHub repository owner");
  assertRepositorySegment(repository, "GitHub repository name");

  if (ref.length === 0 || /\s/.test(ref)) {
    throw new TypeError("GitHub commit reference must be a non-empty token");
  }

  if (token.length === 0) {
    throw new TypeError("GitHub installation token is required");
  }

  const repositoryPath =
    "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repository);
  const encodedRef = encodeURIComponent(ref);
  const [checkRuns, combinedStatus] = await Promise.all([
    fetchGitHubJson({
      url: GITHUB_API_URL + repositoryPath + "/commits/" + encodedRef + "/check-runs?per_page=100",
      token,
      operation: "check runs",
      fetcher
    }),
    fetchGitHubJson({
      url: GITHUB_API_URL + repositoryPath + "/commits/" + encodedRef + "/status?per_page=100",
      token,
      operation: "combined status",
      fetcher
    })
  ]);

  return evaluateCiStatus(checkRuns, combinedStatus, usesOssPolicy(owner));
}

function evaluateCiStatus(
  checkRunsPayload: Record<string, unknown>,
  combinedStatusPayload: Record<string, unknown>,
  strict: boolean
): GitHubCiStatus {
  const rawCheckRuns = checkRunsPayload.check_runs;
  const totalCheckRuns = checkRunsPayload.total_count;
  const rawStatuses = combinedStatusPayload.statuses;
  const totalStatuses = combinedStatusPayload.total_count;
  const combinedState = combinedStatusPayload.state;

  if (
    !Array.isArray(rawCheckRuns) ||
    !isNonNegativeSafeInteger(totalCheckRuns) ||
    !Array.isArray(rawStatuses) ||
    !isNonNegativeSafeInteger(totalStatuses) ||
    typeof combinedState !== "string"
  ) {
    throw new GitHubApiError("GitHub CI status response was malformed", 200, null);
  }

  const checkCount = totalCheckRuns + totalStatuses;

  if (checkCount === 0) {
    return { state: "missing", checkCount: 0 };
  }

  if (totalCheckRuns > rawCheckRuns.length || totalStatuses > rawStatuses.length) {
    return { state: "pending", checkCount };
  }

  let hasPendingCheck = false;
  let hasFailingCheck = false;
  const ignoredFailures: string[] = [];
  const failures: GitHubCiFailure[] = [];

  for (const rawCheckRun of rawCheckRuns) {
    if (!isRecord(rawCheckRun) || typeof rawCheckRun.status !== "string") {
      throw new GitHubApiError("GitHub check run response was malformed", 200, null);
    }

    if (rawCheckRun.status !== "completed") {
      hasPendingCheck = true;
      continue;
    }

    if (typeof rawCheckRun.conclusion !== "string") {
      hasPendingCheck = true;
      continue;
    }

    if (!PASSING_CHECK_CONCLUSIONS.has(rawCheckRun.conclusion)) {
      if (!strict && isVercelAuthorizationFailure(rawCheckRun)) {
        ignoredFailures.push("Vercel authorization");
      } else {
        hasFailingCheck = true;
        failures.push(ciFailure(rawCheckRun, "GitHub check"));
      }
    }
  }

  if (totalStatuses > 0) {
    if (combinedState === "failure" || combinedState === "error") {
      if (rawStatuses.some((status) => !isRecord(status) || typeof status.state !== "string")) {
        throw new GitHubApiError("GitHub combined status response was malformed", 200, null);
      }
      const statuses = rawStatuses as Array<Record<string, unknown>>;
      const failingStatuses = statuses.filter((status) => status.state === "failure" || status.state === "error");
      const nonIgnoredFailures = failingStatuses.filter((status) => strict || !isVercelAuthorizationFailure(status));
      for (const status of failingStatuses) {
        if (!strict && isVercelAuthorizationFailure(status)) ignoredFailures.push("Vercel authorization");
      }
      if (strict || nonIgnoredFailures.length > 0) hasFailingCheck = true;
      failures.push(...nonIgnoredFailures.map((status) => ciFailure(status, "GitHub status")));
    } else if (combinedState === "pending") {
      hasPendingCheck = true;
    } else if (combinedState !== "success") {
      throw new GitHubApiError("GitHub combined status response was malformed", 200, null);
    }
  }

  if (hasFailingCheck) {
    return {
      state: "failing",
      checkCount,
      ...ignoredFailuresField(ignoredFailures),
      ...(failures.length === 0 ? {} : { failures })
    };
  }

  if (hasPendingCheck) {
    return { state: "pending", checkCount, ...ignoredFailuresField(ignoredFailures) };
  }

  if (strict && totalStatuses === 0 && !rawCheckRuns.some((run) => run.conclusion === "success")) {
    return { state: "missing", checkCount };
  }
  return { state: "passing", checkCount, ...ignoredFailuresField(ignoredFailures) };
}

function ciFailure(value: Record<string, unknown>, fallbackName: string): GitHubCiFailure {
  const name = typeof value.name === "string" && value.name.trim().length > 0
    ? value.name.trim()
    : typeof value.context === "string" && value.context.trim().length > 0
      ? value.context.trim()
      : fallbackName;
  const candidateUrl = typeof value.details_url === "string"
    ? value.details_url
    : typeof value.target_url === "string"
      ? value.target_url
      : null;
  return {
    name,
    ...(candidateUrl !== null && /^https?:\/\//i.test(candidateUrl) ? { detailsUrl: candidateUrl } : {})
  };
}

function ignoredFailuresField(ignoredFailures: string[]): { ignoredFailures?: string[] } {
  return ignoredFailures.length === 0 ? {} : { ignoredFailures: [...new Set(ignoredFailures)] };
}

function isVercelAuthorizationFailure(value: Record<string, unknown>): boolean {
  const context = typeof value.context === "string" ? value.context : typeof value.name === "string" ? value.name : "";
  const description = typeof value.description === "string" ? value.description : "";
  const targetUrl = typeof value.target_url === "string" ? value.target_url : typeof value.details_url === "string" ? value.details_url : "";
  return /vercel/i.test(context) && (
    /authorization required/i.test(description) ||
    /authorize/i.test(targetUrl) && /vercel\.com/i.test(targetUrl)
  );
}

async function fetchGitHubJson({
  url,
  token,
  operation,
  fetcher
}: {
  url: string;
  token: string;
  operation: string;
  fetcher: typeof fetch;
}): Promise<Record<string, unknown>> {
  const response = await fetcher(url, {
    method: "GET",
    headers: {
      accept: "application/vnd.github+json",
      authorization: "Bearer " + token,
      "user-agent": GITHUB_USER_AGENT,
      "x-github-api-version": GITHUB_API_VERSION
    }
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

async function readJsonResponse(response: Response): Promise<Record<string, unknown> | null> {
  const body = await readBoundedBody(response, MAX_GITHUB_CI_RESPONSE_BYTES);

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
        "GitHub CI response exceeded the size limit",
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
        "GitHub CI response exceeded the size limit",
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

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
