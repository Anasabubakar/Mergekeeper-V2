import { requireWritePermission } from "../review/oss-policy.ts";
import { GitHubApiError } from "./app-auth.ts";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "MergeKeeper/2";
const MAX_GITHUB_RESPONSE_BYTES = 64 * 1024;

/**
 * Approves a workflow run that GitHub is holding for manual approval.
 *
 * GitHub parks the first workflow run from a new contributor until a maintainer approves
 * it, which stalls CI - and therefore the whole merge decision - until someone notices.
 *
 * This requires the `actions: write` permission on the GitHub App.
 */
export async function approveGitHubWorkflowRun({
  owner,
  repository,
  runId,
  token,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  runId: number;
  token: string;
  fetcher?: typeof fetch;
}): Promise<void> {
  requireWritePermission(owner);
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    throw new TypeError("GitHub workflow run ID must be a positive integer");
  }

  if (token.length === 0) {
    throw new TypeError("GitHub installation token is required");
  }

  const response = await fetcher(
    `${GITHUB_API_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/actions/runs/${runId}/approve`,
    {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: "Bearer " + token,
        "user-agent": GITHUB_USER_AGENT,
        "x-github-api-version": GITHUB_API_VERSION
      }
    }
  );

  if (!response.ok) {
    const detail = await readErrorMessage(response);
    throw new GitHubApiError(
      "GitHub workflow run approval failed with " + response.status + detail,
      response.status,
      response.headers.get("x-github-request-id")
    );
  }
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body = await response.text();
    const payload: unknown = JSON.parse(body.slice(0, MAX_GITHUB_RESPONSE_BYTES));
    const message = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>).message : null;
    return typeof message === "string" ? ": " + message : "";
  } catch {
    return "";
  }
}
