import type { GitHubCiFailure, GitHubCiState } from "./ci-client.ts";
import type { GitHubPullRequestState } from "./merge-client.ts";
import { upsertGitHubIssueComment } from "./review-client.ts";

export type PullRequestBlocker =
  | { kind: "merge_conflict" }
  | { kind: "ci"; state: Exclude<GitHubCiState, "passing">; failures?: GitHubCiFailure[] }
  | { kind: "merge_failed"; reason: string };

/**
 * A short, Telegram-facing note for merge failures that no code-level retry
 * or maintainer override can fix — the block is GitHub's own permission or
 * ruleset enforcement, not MergeKeeper's review. Returns null when the
 * failure reason doesn't match a known unfixable-by-override case.
 */
export function describeUnbypassableMergeFailure(reason: string): string | null {
  if (/resource not accessible by integration/i.test(reason)) {
    return "This is a GitHub App permissions/ruleset problem, not a review problem — merge override can't force it through. Add the MergeKeeper GitHub App as a Bypass actor on the repository's ruleset, or grant it Contents/Pull requests write access.";
  }

  if (/required status check.*(?:is failing|expected)/i.test(reason)) {
    return "This required status check is enforced by the repository's own rules, independent of MergeKeeper's review — merge override can't bypass it unless MergeKeeper is added as a Bypass actor on the ruleset.";
  }

  return null;
}

/**
 * Distinguishes "this commit has no result for a required check yet" - which updating the
 * branch fixes, because the update triggers a fresh CI run - from "the check ran and
 * failed", which it does not. Whether an out-of-date branch blocks a merge at all depends
 * on the repository's ruleset, so this is decided from GitHub's actual rejection rather
 * than assumed from mergeable_state.
 */
export function isStaleBranchRejection(reason: string): boolean {
  if (/is failing\b/i.test(reason)) {
    return false;
  }

  return /required status check[\s\S]*is expected/i.test(reason)
    || /not up to date|out.of.date|base branch was modified/i.test(reason);
}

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
  } else if (/resource not accessible by integration/i.test(blocker.reason)) {
    lines.push(
      "GitHub rejected this as a permissions/ruleset problem, not a review problem — a maintainer merge override cannot force this through.",
      "1. Confirm the MergeKeeper GitHub App has `Contents: Read & write` and `Pull requests: Read & write` permissions for this repository.",
      "2. If this repository uses a ruleset, add the MergeKeeper GitHub App as a **Bypass actor** on it (Settings → Rules → Rulesets → the ruleset → Bypass list) — this is what the \"bypass rules\" checkbox on GitHub's merge button represents, and MergeKeeper can only do the same once it's listed there.",
      "3. Retry the merge once either is fixed."
    );
  } else if (/required status check.*(?:is failing|expected)/i.test(blocker.reason)) {
    lines.push(
      "This required status check is enforced directly by the repository's branch rules, independent of MergeKeeper's own CI evaluation — a maintainer merge override cannot bypass it unless MergeKeeper is authorized to.",
      "1. Wait for the check to pass, or fix the underlying failure.",
      "2. To let an explicit override bypass this check going forward, add the MergeKeeper GitHub App as a **Bypass actor** on the ruleset (Settings → Rules → Rulesets → the ruleset → Bypass list)."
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
