import {
  claimMergeIntentAttempt,
  findPullRequestControl,
  isTelegramBatchCancelled,
  settleMergeIntent,
  type MergeIntentRow,
  type RepositoryRow
} from "../db/operations.ts";
import { describeUnbypassableMergeFailure } from "../github/merge-feedback.ts";
import { executePullRequestAction } from "../telegram/pull-request-action.ts";
import {
  MAX_MERGE_ATTEMPTS,
  RESUME_THROTTLE_MS,
  maybeSendQueueSummary,
  notifyBestEffort
} from "./merge-intent.ts";

export type MergeIntentResumeOutcome = "merged" | "waiting" | "settled" | "skipped";

/** Failures that will reproduce identically on every retry, so the intent is abandoned. */
const TERMINAL_FAILURE = /is (?:closed|merged)|is a draft|is not mergeable|merging is disabled|no longer open/i;

/**
 * Drives one queued merge forward in response to a GitHub webhook. This is what makes the
 * "I'll merge it once CI passes" promise real: the maintainer's intent was persisted, and
 * every CI completion gives it another chance to finish without the maintainer re-asking.
 */
export async function resumeMergeIntent({
  database,
  maintainerId,
  repository,
  intent,
  telegramToken,
  githubAppId,
  githubPrivateKey,
  githubFetcher,
  telegramFetcher,
  now = new Date()
}: {
  database: D1Database;
  maintainerId: number;
  repository: RepositoryRow;
  intent: MergeIntentRow;
  telegramToken: string;
  githubAppId: string;
  githubPrivateKey: string;
  githubFetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
  now?: Date;
}): Promise<MergeIntentResumeOutcome> {
  const chatId = intent.chat_id;

  if (Date.parse(intent.expires_at) <= now.getTime()) {
    await settleMergeIntent(database, intent.id, "expired", "Merge intent expired before CI completed.");
    return "settled";
  }

  // Collapse the webhook burst a single commit produces into one merge attempt.
  if (now.getTime() - Date.parse(intent.updated_at) < RESUME_THROTTLE_MS) {
    return "skipped";
  }

  if (await isTelegramBatchCancelled(database, maintainerId, new Date(intent.batch_started_at_ms))) {
    await settleMergeIntent(database, intent.id, "cancelled", "Maintainer stopped the batch.");
    return "settled";
  }

  const control = await findPullRequestControl(database, maintainerId, repository.id, intent.pr_number);
  if (control?.hold === 1) {
    await settleMergeIntent(database, intent.id, "cancelled", "Pull request is on hold.");
    return "settled";
  }

  if (intent.attempts >= MAX_MERGE_ATTEMPTS) {
    await settleMergeIntent(database, intent.id, "failed", "Merge attempt limit reached.");
    await notifyBestEffort({
      token: telegramToken,
      chatId,
      text:
        "⚠️ Gave up on " + repository.full_name + " #" + intent.pr_number +
        "\nTried " + MAX_MERGE_ATTEMPTS + " times without landing it. Check the PR, then ask me again.",
      fetcher: telegramFetcher,
      database,
      repoId: repository.id,
      pullRequestNumber: intent.pr_number
    });
    return "settled";
  }

  // Two CI completions for the same commit can arrive milliseconds apart; only one wins.
  if (!(await claimMergeIntentAttempt(database, intent.id, intent.updated_at, now))) {
    return "skipped";
  }

  const result = await executePullRequestAction({
    command: {
      kind: "merge",
      repository: repository.full_name,
      pullRequestNumber: intent.pr_number,
      resumed: true,
      ...(intent.review_override === 1 ? { reviewOverride: true } : {}),
      ...(intent.merge_method === null ? {} : { mergeMethod: intent.merge_method }),
      ...(intent.batch_started_at_ms === 0 ? {} : { batchStartedAtMs: intent.batch_started_at_ms })
    },
    database,
    maintainerId,
    chatId,
    token: telegramToken,
    githubAppId,
    githubPrivateKey,
    fetcher: githubFetcher,
    telegramFetcher
  });

  if (result.outcome === "pull_request_action_completed") {
    // handleMerge already settled this intent and kicked the rest of the queue.
    await notifyBestEffort({
      token: telegramToken,
      chatId,
      text: "✅ " + result.message + "\nResumed automatically after CI passed.",
      fetcher: telegramFetcher,
      database,
      repoId: repository.id,
      pullRequestNumber: intent.pr_number
    });
    await maybeSendQueueSummary({
      database,
      maintainerId,
      repository,
      chatId,
      telegramToken,
      telegramFetcher
    });
    return "merged";
  }

  // A deliberate postponement (branch updating, CI still running) is progress, not a
  // problem - staying silent here is what stops the queue from spamming Telegram.
  if (result.deferred === true) {
    return "waiting";
  }

  if (describeUnbypassableMergeFailure(result.message) !== null || TERMINAL_FAILURE.test(result.message)) {
    await settleMergeIntent(database, intent.id, "failed", result.message);
    await notifyBestEffort({
      token: telegramToken,
      chatId,
      text: "⚠️ Dropped " + repository.full_name + " #" + intent.pr_number + " from the merge queue.\n" + result.message,
      fetcher: telegramFetcher,
      database,
      repoId: repository.id,
      pullRequestNumber: intent.pr_number
    });
    await maybeSendQueueSummary({
      database,
      maintainerId,
      repository,
      chatId,
      telegramToken,
      telegramFetcher
    });
    return "settled";
  }

  // Retryable: the attempt counter already advanced, so the next webhook may finish it.
  return "waiting";
}
