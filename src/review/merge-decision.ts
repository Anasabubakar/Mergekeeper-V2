import { usesOssPolicy } from "../review/oss-policy.ts";
import {
  claimPullRequestDecision,
  completePullRequestDecision,
  findPendingMergeIntent,
  findPullRequestControl,
  settleMergeIntent,
  updatePullRequestCiStatus,
  type PullRequestEventRow,
  type RepositoryRow
} from "../db/operations.ts";
import { kickPendingMergeIntents, recordMergeIntent } from "./merge-intent.ts";
import { getGitHubCiStatus, type GitHubCiState } from "../github/ci-client.ts";
import {
  getGitHubPullRequestState,
  mergeGitHubPullRequest,
  updateGitHubPullRequestBranch
} from "../github/merge-client.ts";
import { describeUnbypassableMergeFailure, isStaleBranchRejection, postPullRequestBlockComment } from "../github/merge-feedback.ts";
import {
  createGitHubPullRequestReview,
  upsertGitHubIssueComment
} from "../github/review-client.ts";
import { sendPullRequestNotification } from "../telegram/pr-notify.ts";
import {
  formatGitHubMergeComment,
  formatTelegramPreMergeStatus
} from "../messages/templates.ts";

export type MergeDecisionOutcome =
  | "reviewed"
  | "approved"
  | "branch_updating"
  | "ci_failing"
  | "ci_missing"
  | "ci_pending"
  | "decision_already_claimed"
  | "decision_failed"
  | "draft"
  | "head_changed"
  | "held"
  | "merged"
  | "merge_failed"
  | "merge_conflict"
  | "not_open";

export async function evaluateMergeDecision({
  database,
  maintainerId,
  repository,
  pullRequest,
  deliveryId,
  installationToken,
  telegramUserId,
  telegramToken,
  githubFetcher,
  telegramFetcher
}: {
  database: D1Database;
  maintainerId: number;
  repository: RepositoryRow;
  pullRequest: PullRequestEventRow;
  deliveryId: string;
  installationToken: string;
  telegramUserId: number;
  telegramToken: string;
  githubFetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
}): Promise<MergeDecisionOutcome> {
  const control = await findPullRequestControl(
    database,
    maintainerId,
    repository.id,
    pullRequest.pr_number
  );
  if (control?.hold === 1) {
    return "held";
  }

  const headSha = pullRequest.last_reviewed_head_sha;

  if (headSha === null) {
    throw new Error("Reviewed pull request head SHA is unavailable");
  }

  let ciState: GitHubCiState;
  let ignoredCiFailures: string[] = [];
  let ciFailures: Awaited<ReturnType<typeof getGitHubCiStatus>>["failures"];

  try {
    const ci = await getGitHubCiStatus({
      owner: repository.owner,
      repository: repository.name,
      ref: headSha,
      token: installationToken,
      fetcher: githubFetcher
    });
    ciState = ci.state;
    ignoredCiFailures = ci.ignoredFailures ?? [];
    ciFailures = ci.failures;
  } catch (error) {
    console.error(
      JSON.stringify({
        log: "github_ci_evaluation_failed",
        repository: repository.full_name,
        pullRequestNumber: pullRequest.pr_number,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );
    ciState = "pending";
  }

  await updatePullRequestCiStatus(
    database,
    maintainerId,
    repository.id,
    pullRequest.github_pull_request_id,
    headSha,
    ciState,
    deliveryId
  );

  if (ciState !== "passing") {
    if (ciState === "failing") {
      const current = await readPullRequestStateOrFallback({ repository, pullRequestNumber: pullRequest.pr_number, headSha, installationToken, githubFetcher });
      await tryPostPullRequestBlockComment({
        repository,
        pullRequestNumber: pullRequest.pr_number,
        installationToken,
        state: current,
        blocker: {
          kind: "ci",
          state: ciState,
          ...(ciFailures === undefined ? {} : { failures: ciFailures })
        },
        githubFetcher
      });
    }
    return ciOutcome(ciState);
  }

  let current: Awaited<ReturnType<typeof getGitHubPullRequestState>>;
  try {
    current = await readPullRequestState({ repository, pullRequestNumber: pullRequest.pr_number, installationToken, githubFetcher });
  } catch {
    return "decision_failed";
  }

  if (current.state !== "open") {
    return "not_open";
  }

  if (current.draft) {
    return "draft";
  }

  if (current.headSha !== headSha) {
    return "head_changed";
  }

  if (current.mergeable === false) {
    await tryPostPullRequestBlockComment({
      repository,
      pullRequestNumber: pullRequest.pr_number,
      installationToken,
      state: current,
      blocker: { kind: "merge_conflict" },
      githubFetcher
    });
    return "merge_conflict";
  }

  const claimed = await claimPullRequestDecision(
    database,
    maintainerId,
    repository.id,
    pullRequest.github_pull_request_id,
    headSha,
    deliveryId
  );

  if (!claimed) {
    return "decision_already_claimed";
  }

  try {
    if (usesOssPolicy(repository.owner)) {
      const completed = await completePullRequestDecision(
        database, maintainerId, repository.id, pullRequest.github_pull_request_id, "reviewed"
      );
      return completed ? "reviewed" : "decision_failed";
    }
    const reviewSummary = pullRequest.review_summary ?? "Automated review passed.";
    await createGitHubPullRequestReview({
      owner: repository.owner,
      repository: repository.name,
      pullRequestNumber: pullRequest.pr_number,
      token: installationToken,
      event: "APPROVE",
      body: "**Approved**\n\n" + reviewSummary,
      commitId: headSha,
      fetcher: githubFetcher
    });

    if (repository.merge_permission !== 1) {
      await completePullRequestDecision(
        database,
        maintainerId,
        repository.id,
        pullRequest.github_pull_request_id,
        "approved"
      );
      return "approved";
    }

    if (pullRequest.linked_issue_number === null) {
      throw new Error("Linked issue number is unavailable before merge");
    }

    const latestControl = await findPullRequestControl(
      database,
      maintainerId,
      repository.id,
      pullRequest.pr_number
    );
    if (latestControl?.hold === 1) {
      await completePullRequestDecision(
        database,
        maintainerId,
        repository.id,
        pullRequest.github_pull_request_id,
        "approved_held"
      );
      return "held";
    }

    await sendPullRequestNotification({
      database,
      token: telegramToken,
      maintainerTelegramUserId: telegramUserId,
      repoId: repository.id,
      pullRequestNumber: pullRequest.pr_number,
      text: formatTelegramPreMergeStatus({
        repository: repository.full_name,
        pullRequestNumber: pullRequest.pr_number,
        issueNumber: pullRequest.linked_issue_number,
        reviewSummary,
        ciNote: ignoredCiFailures.length === 0 ? undefined : "Vercel authorization ignored"
      }),
      telegramFetcher
    });

    // Only refresh the branch if GitHub actually rejects the merge for being stale -
    // whether "behind" blocks depends on the repository ruleset, not on the flag alone.
    let merge: Awaited<ReturnType<typeof mergeGitHubPullRequest>>;
    try {
      merge = await mergeGitHubPullRequest({
        owner: repository.owner,
        repository: repository.name,
        pullRequestNumber: pullRequest.pr_number,
        token: installationToken,
        headSha,
        mergeMethod: repository.merge_method,
        fetcher: githubFetcher
      });
    } catch (error) {
      const rejection = error instanceof Error ? error.message : "";
      if (current.mergeableState === "behind" && isStaleBranchRejection(rejection)) {
        await completePullRequestDecision(
          database,
          maintainerId,
          repository.id,
          pullRequest.github_pull_request_id,
          "awaiting_ci"
        );
        return await updateBehindBranch({
          database,
          maintainerId,
          repository,
          pullRequest,
          headSha,
          installationToken,
          telegramUserId,
          githubFetcher
        });
      }
      throw error;
    }

    if (!merge.merged && current.mergeableState === "behind" && isStaleBranchRejection(merge.message)) {
      await completePullRequestDecision(
        database,
        maintainerId,
        repository.id,
        pullRequest.github_pull_request_id,
        "awaiting_ci"
      );
      return await updateBehindBranch({
        database,
        maintainerId,
        repository,
        pullRequest,
        headSha,
        installationToken,
        telegramUserId,
        githubFetcher
      });
    }

    if (!merge.merged) {
      await completePullRequestDecision(
        database,
        maintainerId,
        repository.id,
        pullRequest.github_pull_request_id,
        "merge_failed"
      );

      await tryPostPullRequestBlockComment({
        repository,
        pullRequestNumber: pullRequest.pr_number,
        installationToken,
        state: current,
        blocker: { kind: "merge_failed", reason: merge.message },
        githubFetcher
      });

      try {
        const unbypassableNote = describeUnbypassableMergeFailure(merge.message);
        await sendPullRequestNotification({
          database,
          token: telegramToken,
          maintainerTelegramUserId: telegramUserId,
          repoId: repository.id,
          pullRequestNumber: pullRequest.pr_number,
          text:
            "\u26a0\ufe0f Merge blocked \u2014 " +
            repository.full_name +
            " #" +
            pullRequest.pr_number +
            "\n" +
            merge.message +
            (unbypassableNote === null ? "" : "\n" + unbypassableNote),
          telegramFetcher
        });
      } catch (error) {
        console.error(
          JSON.stringify({
            log: "telegram_merge_blocked_notification_failed",
            repository: repository.full_name,
            pullRequestNumber: pullRequest.pr_number,
            message: error instanceof Error ? error.message : "unknown_error"
          })
        );
      }

      return "merge_failed";
    }

    await completePullRequestDecision(
      database,
      maintainerId,
      repository.id,
      pullRequest.github_pull_request_id,
      "merged"
    );

    const mergedIntent = await findPendingMergeIntent(database, maintainerId, repository.id, pullRequest.pr_number);
    if (mergedIntent !== null) {
      await settleMergeIntent(database, mergedIntent.id, "merged");
    }
    // This merge moved the base branch, so anything else queued here is now stale.
    await kickPendingMergeIntents({
      database,
      maintainerId,
      repository,
      excludePrNumber: pullRequest.pr_number,
      installationToken,
      telegramToken,
      chatIdFallback: telegramUserId,
      githubFetcher,
      telegramFetcher
    });

    try {
      await upsertGitHubIssueComment({
        owner: repository.owner,
        repository: repository.name,
        issueNumber: pullRequest.pr_number,
        token: installationToken,
        marker: "<!-- mergekeeper:merged -->",
        legacyPrefixes: ["**Merged**"],
        body: "<!-- mergekeeper:merged -->\n" + formatGitHubMergeComment({
          mergeMethod: repository.merge_method,
          assignmentStatus: pullRequest.assignment_status,
          linkedIssueNumber: pullRequest.linked_issue_number,
          openerHandle: pullRequest.opener_handle
        }),
        fetcher: githubFetcher
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          log: "github_merge_comment_failed",
          repository: repository.full_name,
          pullRequestNumber: pullRequest.pr_number,
          message: error instanceof Error ? error.message : "unknown_error"
        })
      );
    }

    return "merged";
  } catch (error) {
    await completePullRequestDecision(
      database,
      maintainerId,
      repository.id,
      pullRequest.github_pull_request_id,
      "decision_failed"
    );
    console.error(
      JSON.stringify({
        log: "pull_request_decision_failed",
        repository: repository.full_name,
        pullRequestNumber: pullRequest.pr_number,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );

    const failureReason = error instanceof Error ? error.message : "The merge decision failed without a detailed reason.";
    const unbypassableNote = describeUnbypassableMergeFailure(failureReason);
    await tryPostPullRequestBlockComment({
      repository,
      pullRequestNumber: pullRequest.pr_number,
      installationToken,
      state: current,
      blocker: { kind: "merge_failed", reason: failureReason },
      githubFetcher
    });

    try {
      await sendPullRequestNotification({
        database,
        token: telegramToken,
        maintainerTelegramUserId: telegramUserId,
        repoId: repository.id,
        pullRequestNumber: pullRequest.pr_number,
        text:
          "\u26a0\ufe0f Decision failed \u2014 " +
          repository.full_name +
          " #" +
          pullRequest.pr_number +
          "\n" + failureReason +
          (unbypassableNote === null ? "" : "\n" + unbypassableNote) +
          "\nActionable details were posted on the PR.",
        telegramFetcher
      });
    } catch (notificationError) {
      console.error(
        JSON.stringify({
          log: "telegram_decision_failure_notification_failed",
          repository: repository.full_name,
          pullRequestNumber: pullRequest.pr_number,
          message:
            notificationError instanceof Error ? notificationError.message : "unknown_error"
        })
      );
    }

    return "decision_failed";
  }
}

async function tryPostPullRequestBlockComment({
  repository,
  pullRequestNumber,
  installationToken,
  state,
  blocker,
  githubFetcher
}: {
  repository: RepositoryRow;
  pullRequestNumber: number;
  installationToken: string;
  state: Awaited<ReturnType<typeof getGitHubPullRequestState>>;
  blocker: Parameters<typeof postPullRequestBlockComment>[0]["blocker"];
  githubFetcher?: typeof fetch;
}): Promise<void> {
  try {
    await postPullRequestBlockComment({
      owner: repository.owner,
      repository: repository.name,
      pullRequestNumber,
      token: installationToken,
      state,
      blocker,
      fetcher: githubFetcher
    });
  } catch (error) {
    console.error(JSON.stringify({
      log: "github_merge_block_comment_failed",
      repository: repository.full_name,
      pullRequestNumber,
      message: error instanceof Error ? error.message : "unknown_error"
    }));
  }
}

async function readPullRequestState({
  repository,
  pullRequestNumber,
  installationToken,
  githubFetcher
}: {
  repository: RepositoryRow;
  pullRequestNumber: number;
  installationToken: string;
  githubFetcher?: typeof fetch;
}): Promise<Awaited<ReturnType<typeof getGitHubPullRequestState>>> {
  try {
    return await getGitHubPullRequestState({
      owner: repository.owner,
      repository: repository.name,
      pullRequestNumber,
      token: installationToken,
      fetcher: githubFetcher
    });
  } catch (error) {
    console.error(JSON.stringify({
      log: "github_pull_request_state_failed",
      repository: repository.full_name,
      pullRequestNumber,
      message: error instanceof Error ? error.message : "unknown_error"
    }));
    throw error;
  }
}

async function readPullRequestStateOrFallback({
  repository,
  pullRequestNumber,
  headSha,
  installationToken,
  githubFetcher
}: {
  repository: RepositoryRow;
  pullRequestNumber: number;
  headSha: string;
  installationToken: string;
  githubFetcher?: typeof fetch;
}): Promise<Awaited<ReturnType<typeof getGitHubPullRequestState>>> {
  try {
    return await readPullRequestState({ repository, pullRequestNumber, installationToken, githubFetcher });
  } catch {
    return { state: "open", draft: false, headSha, mergeable: null };
  }
}

async function updateBehindBranch({
  database,
  maintainerId,
  repository,
  pullRequest,
  headSha,
  installationToken,
  telegramUserId,
  githubFetcher
}: {
  database: D1Database;
  maintainerId: number;
  repository: RepositoryRow;
  pullRequest: PullRequestEventRow;
  headSha: string;
  installationToken: string;
  telegramUserId: number;
  githubFetcher?: typeof fetch;
}): Promise<MergeDecisionOutcome> {
  try {
    await updateGitHubPullRequestBranch({
      owner: repository.owner,
      repository: repository.name,
      pullRequestNumber: pullRequest.pr_number,
      token: installationToken,
      expectedHeadSha: headSha,
      fetcher: githubFetcher
    });

    // Queue it durably so the CI run this update triggers can finish the merge, rather
    // than relying on the review status still being re-derivable when that webhook lands.
    await recordMergeIntent({
      database,
      maintainerId,
      repository,
      pullRequestNumber: pullRequest.pr_number,
      githubPullRequestId: pullRequest.github_pull_request_id,
      chatId: telegramUserId,
      reviewOverride: false,
      mergeMethod: repository.merge_method,
      waitingOn: "branch_update",
      headSha
    });

    await upsertGitHubIssueComment({
      owner: repository.owner,
      repository: repository.name,
      issueNumber: pullRequest.pr_number,
      token: installationToken,
      marker: "<!-- mergekeeper:branch-update -->",
      body:
        "<!-- mergekeeper:branch-update -->\n" +
        "**MergeKeeper merge status**\n\n" +
        "Status: **updating branch**\n\n" +
        "This branch is out-of-date with the base branch. MergeKeeper requested an automatic update from `" +
        (repository.owner + "/" + repository.name) +
        "`'s base branch. CI will run on the new commit and MergeKeeper will resume the merge decision automatically once it reports.",
      fetcher: githubFetcher
    });

    return "branch_updating";
  } catch (error) {
    console.error(
      JSON.stringify({
        log: "github_branch_update_failed",
        repository: repository.full_name,
        pullRequestNumber: pullRequest.pr_number,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );

    const failureReason =
      error instanceof Error
        ? error.message
        : "Automatically updating the branch failed without a detailed reason.";
    await tryPostPullRequestBlockComment({
      repository,
      pullRequestNumber: pullRequest.pr_number,
      installationToken,
      state: { state: "open", draft: false, headSha, mergeable: true, mergeableState: "behind" },
      blocker: { kind: "merge_failed", reason: failureReason },
      githubFetcher
    });

    return "merge_failed";
  }
}

function ciOutcome(state: Exclude<GitHubCiState, "passing">): MergeDecisionOutcome {
  if (state === "failing") {
    return "ci_failing";
  }

  if (state === "missing") {
    return "ci_missing";
  }

  return "ci_pending";
}
