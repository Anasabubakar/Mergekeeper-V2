import { createGitHubInstallationToken, GitHubApiError } from "../github/app-auth.ts";
import { getGitHubCiStatus } from "../github/ci-client.ts";
import {
  closeGitHubPullRequest,
  getGitHubPullRequestState,
  mergeGitHubPullRequest,
  updateGitHubPullRequestBranch
} from "../github/merge-client.ts";
import { describeUnbypassableMergeFailure, postPullRequestBlockComment } from "../github/merge-feedback.ts";
import {
  createGitHubIssueComment,
  upsertGitHubIssueComment,
  createGitHubPullRequestReview
} from "../github/review-client.ts";
import {
  findPullRequestControl,
  findPullRequestEventByNumber,
  findRepositoryByFullName,
  updatePullRequestStatus,
  type RepositoryRow
} from "../db/operations.ts";
import {
  formatGitHubMergeComment,
  formatTelegramPreMergeStatus
} from "../messages/templates.ts";
import { sendTelegramMessage } from "./bot-api.ts";
import type { PullRequestActionCommand } from "./pull-request-action-command.ts";

export async function handlePullRequestAction({
  command,
  database,
  maintainerId,
  chatId,
  token,
  githubAppId,
  githubPrivateKey,
  fetcher,
  telegramFetcher
}: {
  command: PullRequestActionCommand;
  database: D1Database;
  maintainerId: number;
  chatId: number;
  token: string;
  githubAppId: string;
  githubPrivateKey: string;
  fetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
}): Promise<"pull_request_action_completed" | "pull_request_action_blocked" | "pull_request_action_failed"> {
  const result = await executePullRequestAction({
    command,
    database,
    maintainerId,
    chatId,
    token,
    githubAppId,
    githubPrivateKey,
    fetcher,
    telegramFetcher
  });
  await sendTelegramMessage({ token, chatId, text: result.message, fetcher: telegramFetcher });
  return result.outcome;
}

export async function executePullRequestAction({
  command,
  database,
  maintainerId,
  chatId,
  token,
  githubAppId,
  githubPrivateKey,
  fetcher,
  telegramFetcher
}: {
  command: PullRequestActionCommand;
  database: D1Database;
  maintainerId: number;
  chatId: number;
  token: string;
  githubAppId: string;
  githubPrivateKey: string;
  fetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
}): Promise<{
  outcome: "pull_request_action_completed" | "pull_request_action_blocked" | "pull_request_action_failed";
  message: string;
}> {
  const repository = await findRepositoryByFullName(database, maintainerId, command.repository);

  if (repository === null || repository.active !== 1) {
    return {
      outcome: "pull_request_action_blocked",
      message: `Repository not connected - ${command.repository}`
    };
  }

  let state: Awaited<ReturnType<typeof getGitHubPullRequestState>> | null = null;
  let installationTokenValue: string | null = null;
  try {
    const installationToken = await createGitHubInstallationToken({
      appId: githubAppId,
      installationId: repository.github_installation_id,
      privateKey: githubPrivateKey,
      fetcher
    });
    installationTokenValue = installationToken.token;
    state = await getGitHubPullRequestState({
      owner: repository.owner,
      repository: repository.name,
      pullRequestNumber: command.pullRequestNumber,
      token: installationToken.token,
      fetcher
    });

    if (command.kind === "comment") {
      await createGitHubIssueComment({
        owner: repository.owner,
        repository: repository.name,
        issueNumber: command.pullRequestNumber,
        token: installationToken.token,
        body: command.body,
        fetcher
      });
      return {
        outcome: "pull_request_action_completed",
        message: `Comment posted - ${repository.full_name} PR #${command.pullRequestNumber}`
      };
    }

    if (command.kind === "close") {
      if (state.state !== "open") {
        return {
          outcome: "pull_request_action_blocked",
          message: `Close skipped - ${repository.full_name} PR #${command.pullRequestNumber} is already ${state.state}.`
        };
      }

      await closeGitHubPullRequest({
        owner: repository.owner,
        repository: repository.name,
        pullRequestNumber: command.pullRequestNumber,
        token: installationToken.token,
        fetcher
      });
      await updatePullRequestStatus(database, maintainerId, repository.id, command.pullRequestNumber, "closed_by_maintainer");
      return {
        outcome: "pull_request_action_completed",
        message: `Closed - ${repository.full_name} PR #${command.pullRequestNumber}`
      };
    }

    const mergeResult = await handleMerge({
      database,
      maintainerId,
      repository,
      pullRequestNumber: command.pullRequestNumber,
      state,
      installationToken: installationToken.token,
      token,
      chatId,
      reviewOverride: command.reviewOverride === true,
      mergeMethod: command.mergeMethod,
      fetcher,
      telegramFetcher
    });
    if (
      command.kind === "merge" &&
      mergeResult.outcome === "pull_request_action_blocked" &&
      !mergeResult.message.startsWith("Merge deferred")
    ) {
      await postBlockCommentBestEffort({
        owner: repository.owner,
        repository: repository.name,
        pullRequestNumber: command.pullRequestNumber,
        token: installationToken.token,
        state,
        blocker: { kind: "merge_failed", reason: mergeResult.message },
        fetcher
      });
    }
    return mergeResult;
  } catch (error) {
    console.error(JSON.stringify({
      log: "telegram_pull_request_action_failed",
      repository: repository.full_name,
      pullRequestNumber: command.pullRequestNumber,
      action: command.kind,
      message: error instanceof Error ? error.message : "unknown_error"
    }));
    const detail = error instanceof GitHubApiError ? ` ${error.message}` : "";
    if (command.kind === "merge" && state !== null && installationTokenValue !== null) {
      await postBlockCommentBestEffort({
        owner: repository.owner,
        repository: repository.name,
        pullRequestNumber: command.pullRequestNumber,
        token: installationTokenValue,
        state,
        blocker: { kind: "merge_failed", reason: detail.trim() || "The merge action failed before GitHub returned a detailed reason." },
        fetcher
      });
    }
    const unbypassableNote = describeUnbypassableMergeFailure(detail);
    return {
      outcome: "pull_request_action_failed",
      message: `Action failed - ${repository.full_name} PR #${command.pullRequestNumber}.${detail} No further action was taken.${unbypassableNote === null ? "" : `\n${unbypassableNote}`}`
    };
  }
}

async function handleMerge({
  database,
  maintainerId,
  repository,
  pullRequestNumber,
  state,
  installationToken,
  token,
  chatId,
  reviewOverride,
  mergeMethod,
  fetcher,
  telegramFetcher
}: {
  database: D1Database;
  maintainerId: number;
  repository: RepositoryRow;
  pullRequestNumber: number;
  state: Awaited<ReturnType<typeof getGitHubPullRequestState>>;
  installationToken: string;
  token: string;
  chatId: number;
  reviewOverride: boolean;
  mergeMethod?: "squash" | "merge";
  fetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
}): Promise<{
  outcome: "pull_request_action_completed" | "pull_request_action_blocked";
  message: string;
}> {
  if (state.state !== "open") {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} is ${state.state}.`);
  }
  if (state.draft) {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} is a draft.`);
  }
  if (repository.merge_permission !== 1) {
    return blocked(`Merge blocked - merging is disabled for ${repository.full_name}.`);
  }
  const control = await findPullRequestControl(database, maintainerId, repository.id, pullRequestNumber);
  if (control?.hold === 1) {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} is on hold.`);
  }
  const event = await findPullRequestEventByNumber(database, maintainerId, repository.id, pullRequestNumber);
  if (!reviewOverride && (event === null || event.last_reviewed_head_sha === null)) {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} has no completed MergeKeeper review.`);
  }
  if (!reviewOverride && event !== null && event.scope_check_result !== "in_scope") {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} did not receive an in-scope review.`);
  }
  if (!reviewOverride && event !== null && event.last_reviewed_head_sha !== state.headSha) {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} changed after its last review.`);
  }
  let ciState: "passing" | "failing" | "pending" | "missing" | "unknown" = "unknown";
  let ciNote: string | undefined;
  try {
    const ci = await getGitHubCiStatus({ owner: repository.owner, repository: repository.name, ref: state.headSha, token: installationToken, fetcher });
    ciState = ci.state;
    ciNote = ci.ignoredFailures?.length === 0 ? undefined : "Vercel authorization ignored";
  } catch (error) {
    if (!reviewOverride) throw error;
  }
  if (!reviewOverride && ciState !== "passing") {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} CI is ${ciState}.`);
  }
  if (state.mergeable === false) {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} is not mergeable.`);
  }
  if (state.mergeableState === "behind") {
    try {
      await updateGitHubPullRequestBranch({
        owner: repository.owner,
        repository: repository.name,
        pullRequestNumber,
        token: installationToken,
        expectedHeadSha: state.headSha,
        fetcher
      });
      try {
        await upsertGitHubIssueComment({
          owner: repository.owner,
          repository: repository.name,
          issueNumber: pullRequestNumber,
          token: installationToken,
          marker: "<!-- mergekeeper:branch-update -->",
          body:
            "<!-- mergekeeper:branch-update -->\n" +
            "**MergeKeeper merge status**\n\n" +
            "Status: **updating branch**\n\n" +
            "This branch is out-of-date with the base branch. MergeKeeper requested an automatic update per the maintainer's merge request. CI will run on the new commit and MergeKeeper will resume the merge decision automatically once it reports.",
          fetcher
        });
      } catch (error) {
        console.error(JSON.stringify({ log: "github_manual_branch_update_comment_failed", repository: repository.full_name, pullRequestNumber, message: error instanceof Error ? error.message : "unknown_error" }));
      }
      return blocked(`Merge deferred - ${repository.full_name} PR #${pullRequestNumber} was out-of-date with its base branch. MergeKeeper requested an automatic update; it will re-review the new commit and resume the merge once CI passes.`);
    } catch (error) {
      return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} is out-of-date with its base branch, and the automatic update failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
  if (!reviewOverride && (event === null || event.linked_issue_number === null)) {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber} has no linked issue.`);
  }

  const selectedMergeMethod = mergeMethod ?? repository.merge_method;

  await sendTelegramMessage({
    token,
    chatId,
    text: formatTelegramPreMergeStatus({
      repository: repository.full_name,
      pullRequestNumber,
      issueNumber: event?.linked_issue_number ?? null,
      reviewSummary: reviewOverride
        ? "Maintainer explicitly authorized merge without a MergeKeeper review."
        : event?.review_summary ?? "Maintainer requested merge after review.",
      scopeStatus: event?.scope_check_result === "in_scope" ? "in_scope" : "needs_call",
      ciNote: reviewOverride
        ? ciState === "unknown" ? "bypassed by maintainer"
          : `bypassed by maintainer${ciState === "failing" ? " (reported failing)" : ""}`
        : ciNote
    }),
    fetcher: telegramFetcher
  });

  if (reviewOverride) {
    await createGitHubPullRequestReview({
      owner: repository.owner,
      repository: repository.name,
      pullRequestNumber,
      token: installationToken,
      event: "APPROVE",
      body: "**Approved**\n\nMaintainer-authorized dependency-bot merge.",
      commitId: state.headSha,
      fetcher
    });
  }

  const merge = await mergeGitHubPullRequest({
    owner: repository.owner,
    repository: repository.name,
    pullRequestNumber,
    token: installationToken,
    headSha: state.headSha,
    mergeMethod: selectedMergeMethod,
    fetcher
  });
  if (!merge.merged) {
    return blocked(`Merge blocked - ${repository.full_name} PR #${pullRequestNumber}\n${merge.message}`);
  }

  await updatePullRequestStatus(database, maintainerId, repository.id, pullRequestNumber, "merged_by_maintainer");
  try {
    await upsertGitHubIssueComment({
      owner: repository.owner,
      repository: repository.name,
      issueNumber: pullRequestNumber,
      token: installationToken,
      marker: "<!-- mergekeeper:merged -->",
      legacyPrefixes: ["**Merged**"],
      body: "<!-- mergekeeper:merged -->\n" + formatGitHubMergeComment({
        mergeMethod: selectedMergeMethod,
        assignmentStatus: event?.assignment_status ?? null,
        linkedIssueNumber: event?.linked_issue_number ?? null,
        openerHandle: event?.opener_handle ?? "unknown"
      }),
      fetcher
    });
  } catch (error) {
    console.error(JSON.stringify({ log: "github_manual_merge_comment_failed", repository: repository.full_name, pullRequestNumber, message: error instanceof Error ? error.message : "unknown_error" }));
  }
  return {
    outcome: "pull_request_action_completed",
    message: `Merged - ${repository.full_name} PR #${pullRequestNumber} (${selectedMergeMethod})${reviewOverride ? " with maintainer review override" : ""}.`
  };
}

function blocked(message: string): {
  outcome: "pull_request_action_blocked";
  message: string;
} {
  return { outcome: "pull_request_action_blocked", message };
}

async function postBlockCommentBestEffort(
  input: Parameters<typeof postPullRequestBlockComment>[0]
): Promise<void> {
  try {
    await postPullRequestBlockComment(input);
  } catch (error) {
    console.error(JSON.stringify({
      log: "github_merge_failure_comment_failed",
      repository: `${input.owner}/${input.repository}`,
      pullRequestNumber: input.pullRequestNumber,
      message: error instanceof Error ? error.message : "unknown_error"
    }));
  }
}
