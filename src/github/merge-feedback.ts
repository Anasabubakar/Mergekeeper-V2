import type { GitHubCiFailure, GitHubCiState } from "./ci-client.ts";
import type { GitHubPullRequestState } from "./merge-client.ts";
import { upsertGitHubIssueComment } from "./review-client.ts";

export type PullRequestBlocker =
  | { kind: "merge_conflict" }
  | { kind: "ci"; state: Exclude<GitHubCiState, "passing">; failures?: GitHubCiFailure[] }
  | { kind: "merge_failed"; reason: string };

export async function postPullRequestBlockComment({
  owner,
  repository,
  pullRequestNumber,
  token,
  state,
  blocker,
  fetcher = fetch
}: {
  owner: string;
  repository: string;
  pullRequestNumber: number;
  token: string;
  state: GitHubPullRequestState;
  blocker: PullRequestBlocker;
  fetcher?: typeof fetch;
}): Promise<void> {
  await upsertGitHubIssueComment({
    owner,
    repository,
    issueNumber: pullRequestNumber,
    token,
    marker: "<!-- mergekeeper:merge-status -->",
    legacyPrefixes: ["**MergeKeeper merge status**"],
    body: formatPullRequestBlockComment(state, blocker),
    fetcher
  });
}

function formatPullRequestBlockComment(
  state: GitHubPullRequestState,
  blocker: PullRequestBlocker
): string {
  const baseBranch = state.baseRef ?? "the base branch";
  const lines = [
    "<!-- mergekeeper:merge-status -->",
    "**MergeKeeper merge status**",
    "",
    "Status: **blocked**",
    `PR state: **${state.state}**`,
    `Mergeability: **${state.mergeable === null ? "unknown" : state.mergeable ? "mergeable" : "conflicts / not mergeable"}**`,
    `Checked commit: \`${state.headSha}\`.`,
    ""
  ];

  if (blocker.kind === "merge_conflict") {
    lines.push(
      "Reason: This branch has merge conflicts with the current base branch.",
      "",
      "Next steps:",
      `1. Update this branch with the latest \`${baseBranch}\` (rebase or merge \`${baseBranch}\` into the branch).`,
      "2. Resolve every conflict locally.",
      "3. Run the relevant tests, commit the resolution, and push it.",
      "4. MergeKeeper will automatically re-review the new head commit after the push."
    );
    return lines.join("\n");
  }

  if (blocker.kind === "ci") {
    const label = blocker.state === "failing"
      ? "One or more required CI checks failed."
      : blocker.state === "missing"
        ? "No CI result was reported for this commit."
        : "Required CI checks are still running.";
    lines.push("Reason: " + label);
    if (blocker.failures !== undefined && blocker.failures.length > 0) {
      lines.push("", "Failing checks:");
      for (const failure of blocker.failures) {
        const safeName = failure.name.replace(/`/g, "'");
        lines.push(`- \`${safeName}\`${failure.detailsUrl === undefined ? "" : ` - [view details](${failure.detailsUrl})`}`);
      }
    }
    lines.push(
      "",
      "Next steps:",
      "1. Open the failing check details above and fix the reported error.",
      "2. Run the same checks locally where possible.",
      "3. Commit and push the fix.",
      "4. MergeKeeper will automatically re-review the updated PR."
    );
    return lines.join("\n");
  }

  const conflict = /conflict|not mergeable|merge conflict/i.test(blocker.reason) || state.mergeable === false;
  lines.push("Reason:", blocker.reason, "", "Next steps:");
  if (conflict) {
    lines.push(
      `1. Update this branch with the latest \`${baseBranch}\`.`,
      "2. Resolve the merge conflicts locally.",
      "3. Run the relevant tests, commit, and push the fix.",
      "4. MergeKeeper will automatically re-review the new head commit."
    );
  } else if (/preview deployment|required deployment/i.test(blocker.reason)) {
    lines.push(
      "1. Authorize or complete the required Preview deployment, or update the repository ruleset.",
      "2. Retry the merge after GitHub reports the deployment successfully."
    );
  } else {
    lines.push(
      "1. Check the linked GitHub status and repository-rule details.",
      "2. Fix the reported issue or update the repository rule.",
      "3. Push a new commit or retry after the requirement becomes eligible."
    );
  }
  return lines.join("\n");
}
