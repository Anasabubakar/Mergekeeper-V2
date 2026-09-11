const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "MergeKeeper/2";
const MAX_GITHUB_RESPONSE_BYTES = 512 * 1024;
const REPOSITORIES_PER_PAGE = 25;
const MAX_REPOSITORY_PAGES = 100;

export interface GitHubInstallationRepository {
  id: number;
  owner: string;
  name: string;
  fullName: string;
}

export class GitHubRepositoryApiError extends Error {
  readonly status: number;
  readonly requestId: string | null;

  constructor(message: string, status: number, requestId: string | null) {
    super(message);
    this.name = "GitHubRepositoryApiError";
    this.status = status;
    this.requestId = requestId;
  }
}

export async function listGitHubInstallationRepositories({
  installationToken,
  fetcher = fetch
}: {
  installationToken: string;
  fetcher?: typeof fetch;
}): Promise<GitHubInstallationRepository[]> {
  if (installationToken.length === 0) {
    throw new TypeError("GitHub installation token must not be empty");
  }

  const repositories: GitHubInstallationRepository[] = [];
  const repositoryIds = new Set<number>();

  for (let page = 1; page <= MAX_REPOSITORY_PAGES; page += 1) {
    const url = new URL(`${GITHUB_API_URL}/installation/repositories`);
    url.searchParams.set("per_page", String(REPOSITORIES_PER_PAGE));
    url.searchParams.set("page", String(page));
    const response = await fetcher(url, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${installationToken}`,
        "user-agent": GITHUB_USER_AGENT,
        "x-github-api-version": GITHUB_API_VERSION
      }
    });
    const payload = await readJsonResponse(response);

    if (!response.ok) {
      const detail = typeof payload?.message === "string" ? `: ${payload.message}` : "";
      throw new GitHubRepositoryApiError(
        `GitHub installation repository request failed with ${response.status}${detail}`,
        response.status,
        response.headers.get("x-github-request-id")
      );
    }

    const pageRepositories = parseRepositoryPage(payload, response);

    for (const repository of pageRepositories) {
      if (repositoryIds.has(repository.id)) {
        throw new GitHubRepositoryApiError(
          "GitHub installation repository response contained a duplicate repository",
          response.status,
          response.headers.get("x-github-request-id")
        );
      }

      repositoryIds.add(repository.id);
      repositories.push(repository);
    }

    if (pageRepositories.length < REPOSITORIES_PER_PAGE) {
      return repositories;
    }
  }

  throw new GitHubRepositoryApiError(
    "GitHub installation repository list exceeded the page limit",
    200,
    null
  );
}

function parseRepositoryPage(
  payload: Record<string, unknown> | null,
  response: Response
): GitHubInstallationRepository[] {
  if (payload === null || !Array.isArray(payload.repositories)) {
    throw malformedResponse(response);
  }

  return payload.repositories.map((value) => {
    const repository = isRecord(value) ? value : null;
    const owner = isRecord(repository?.owner) ? repository.owner : null;

    if (
      repository === null ||
      typeof repository.id !== "number" ||
      !Number.isSafeInteger(repository.id) ||
      repository.id <= 0 ||
      typeof repository.name !== "string" ||
      repository.name.length === 0 ||
      typeof repository.full_name !== "string" ||
      repository.full_name.length === 0 ||
      owner === null ||
      typeof owner.login !== "string" ||
      owner.login.length === 0 ||
      repository.full_name.toLowerCase() !==
        `${owner.login}/${repository.name}`.toLowerCase()
    ) {
      throw malformedResponse(response);
    }

    return {
      id: repository.id,
      owner: owner.login,
      name: repository.name,
      fullName: repository.full_name
    };
  });
}

function malformedResponse(response: Response): GitHubRepositoryApiError {
  return new GitHubRepositoryApiError(
    "GitHub installation repository response was malformed",
    response.status,
    response.headers.get("x-github-request-id")
  );
}

export type GitHubCollaboratorPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/**
 * Permission level a user holds on a repository. A 404 means GitHub will not confirm any
 * association - an outside contributor on a public repo - which is "none", not an error.
 */
export async function getGitHubCollaboratorPermission({
  owner,
  repository,
  username,
  token,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  username: string;
  token: string;
  fetcher?: typeof fetch;
}): Promise<GitHubCollaboratorPermission> {
  const url = `${GITHUB_API_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/collaborators/${encodeURIComponent(username)}/permission`;
  const response = await fetcher(url, {
    method: "GET",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": GITHUB_USER_AGENT,
      "x-github-api-version": GITHUB_API_VERSION
    }
  });

  if (response.status === 404 || response.status === 403) {
    return "none";
  }

  const payload = await readJsonResponse(response);

  if (!response.ok) {
    const detail = typeof payload?.message === "string" ? `: ${payload.message}` : "";
    throw new GitHubRepositoryApiError(
      `GitHub collaborator permission request failed with ${response.status}${detail}`,
      response.status,
      response.headers.get("x-github-request-id")
    );
  }

  const permission = payload?.permission;

  return permission === "admin" || permission === "maintain" || permission === "write" ||
    permission === "triage" || permission === "read"
    ? permission
    : "none";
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
      throw new GitHubRepositoryApiError(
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
      throw new GitHubRepositoryApiError(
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
