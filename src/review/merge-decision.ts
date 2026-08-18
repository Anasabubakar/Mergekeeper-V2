import {
  claimPullRequestDecision,
  completePullRequestDecision,
  findPullRequestControl,
  updatePullRequestCiStatus,
  type PullRequestEventRow,
  type RepositoryRow
} from "../db/operations.ts";
import { getGitHubCiStatus, type GitHubCiState } from "../github/ci-client.ts";
import {
  getGitHubPullRequestState,
  mergeGitHubPullRequest
} from "../github/merge-client.ts";
import {
  createGitHubIssueComment,
  createGitHubPullRequestReview
} from "../github/review-client.ts";
import { sendTelegramMessage } from "../telegram/bot-api.ts";
import { formatTelegramPreMergeStatus } from "../messages/templates.ts";

export type MergeDecisionOutcome =
  | "approved"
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

  try {
    const ci = await getGitHubCiStatus({
      owner: repository.owner,
      repository: repository.name,
      ref: headSha,
      token: installationToken,
      fetcher: githubFetcher
    });
    ciState = ci.state;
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
    return ciOutcome(ciState);
  }

  let current;

  try {
    current = await getGitHubPullRequestState({
      owner: repository.owner,
      repository: repository.name,
      pullRequestNumber: pullRequest.pr_number,
      token: installationToken,
      fetcher: githubFetcher
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        log: "github_pull_request_state_failed",
        repository: repository.full_name,
        pullRequestNumber: pullRequest.pr_number,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );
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

    await sendTelegramMessage({
      token: telegramToken,
      chatId: telegramUserId,
      text: formatTelegramPreMergeStatus({
        repository: repository.full_name,
        pullRequestNumber: pullRequest.pr_number,
        issueNumber: pullRequest.linked_issue_number,
        reviewSummary
      }),
      fetcher: telegramFetcher
    });

    const merge = await mergeGitHubPullRequest({
      owner: repository.owner,
      repository: repository.name,
      pullRequestNumber: pullRequest.pr_number,
      token: installationToken,
      headSha,
      mergeMethod: repository.merge_method,
      fetcher: githubFetcher
    });

    if (!merge.merged) {
      await completePullRequestDecision(
        database,
        maintainerId,
        repository.id,
        pullRequest.github_pull_request_id,
        "merge_failed"
      );

      try {
        await sendTelegramMessage({
          token: telegramToken,
          chatId: telegramUserId,
          text:
            "\u26a0\ufe0f Merge blocked \u2014 " +
            repository.full_name +
            " #" +
            pullRequest.pr_number +
            "\n" +
            merge.message,
          fetcher: telegramFetcher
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

    try {
      await createGitHubIssueComment({
        owner: repository.owner,
        repository: repository.name,
        issueNumber: pullRequest.pr_number,
        token: installationToken,
        body: formatMergeComment(repository, pullRequest),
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

    try {
      await sendTelegramMessage({
        token: telegramToken,
        chatId: telegramUserId,
        text:
          "\u26a0\ufe0f Decision failed \u2014 " +
          repository.full_name +
          " #" +
          pullRequest.pr_number +
          "\nNo merge was completed. Manual review is required.",
        fetcher: telegramFetcher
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

function ciOutcome(state: Exclude<GitHubCiState, "passing">): MergeDecisionOutcome {
  if (state === "failing") {
    return "ci_failing";
  }

  if (state === "missing") {
    return "ci_missing";
  }

  return "ci_pending";
}

function formatMergeComment(
  repository: RepositoryRow,
  pullRequest: PullRequestEventRow
): string {
  const lines = ["**Merged**", "", "Merged with `" + repository.merge_method + "`."];

  if (
    pullRequest.assignment_status === "assigned_match" &&
    pullRequest.linked_issue_number !== null
  ) {
    lines.push(
      "",
      "Point eligible: @" +
        pullRequest.opener_handle.replace(/^@/, "") +
        " was the recorded assignee for `#" +
        pullRequest.linked_issue_number +
        "`."
    );
  }

  return lines.join("\n");
}
