import { getGitHubCollaboratorPermission } from "./repository-client.ts";

/** Permissions that imply the commenter can speak for the repository. */
const TRUSTED_PERMISSIONS = new Set(["admin", "maintain", "write"]);

/**
 * Detects "@mergekeeper review" in a PR comment.
 *
 * This is the escape hatch for a review that never happened: a dropped webhook delivery,
 * a push that arrived while the worker was down. Rather than leaving the contributor to
 * wait on a maintainer, they can ask for the review themselves.
 */
export function parseReviewTriggerComment(body: string, appSlug: string): boolean {
  if (body.length === 0 || body.length > 65536) {
    return false;
  }

  const slug = appSlug.replace(/^@/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)@${slug}(?:\\[bot\\])?\\s+review\\b`, "i").test(body);
}

/**
 * The PR author may re-trigger a review of their own work; anyone else needs write access.
 * Without the author clause the feature would not serve the contributor it exists for;
 * without the permission check any passer-by could burn the maintainer's AI quota.
 */
export async function isAuthorizedReviewTrigger({
  owner,
  repository,
  commentAuthorLogin,
  pullRequestAuthorLogin,
  token,
  fetcher
}: {
  owner: string;
  repository: string;
  commentAuthorLogin: string;
  pullRequestAuthorLogin: string | null;
  token: string;
  fetcher?: typeof fetch;
}): Promise<boolean> {
  if (
    pullRequestAuthorLogin !== null &&
    commentAuthorLogin.toLowerCase() === pullRequestAuthorLogin.toLowerCase()
  ) {
    return true;
  }

  const permission = await getGitHubCollaboratorPermission({
    owner,
    repository,
    username: commentAuthorLogin,
    token,
    fetcher
  });

  return TRUSTED_PERMISSIONS.has(permission);
}
