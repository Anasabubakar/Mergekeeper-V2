import {
  listPendingMergeIntents,
  listRecentMergeIntents,
  recordMergeIntentBranchUpdate,
  settleMergeIntent,
  upsertMergeIntent,
  type MergeIntentRow,
  type RepositoryRow
} from "../db/operations.ts";
import {
  getGitHubPullRequestState,
  updateGitHubPullRequestBranch
} from "../github/merge-client.ts";
import { formatTelegramMergeQueueSummary } from "../messages/templates.ts";
import { sendTelegramMessage } from "../telegram/bot-api.ts";
import { sendPullRequestNotification } from "../telegram/pr-notify.ts";

/** Merge attempts before an intent is abandoned, so a persistently rejected PR cannot spin. */
export const MAX_MERGE_ATTEMPTS = 6;
/** Branch refreshes before an intent gives up; a busy base branch can out-run any queue. */
export const MAX_BRANCH_UPDATES = 5;
export const MERGE_INTENT_TTL_MS = 6 * 60 * 60 * 1000;
/**
 * One commit fans out into check_run x N + check_suite + workflow_job x N + workflow_run
 * + status. Collapsing that burst is what keeps a single CI cycle from consuming the whole
 * attempt budget in seconds.
 */
export const RESUME_THROTTLE_MS = 20_000;
/** Bounds the GitHub calls a single webhook can trigger while draining the queue. */
export const MAX_KICKS_PER_MERGE = 5;

export async function recordMergeIntent({
  database,
  maintainerId,
  repository,
  pullRequestNumber,
  githubPullRequestId,
  chatId,
  reviewOverride,
  mergeMethod,
  waitingOn,
  headSha,
  batchStartedAtMs
}: {
  database: D1Database;
  maintainerId: number;
  repository: RepositoryRow;
  pullRequestNumber: number;
  githubPullRequestId?: number | null;
  chatId: number;
  reviewOverride: boolean;
  mergeMethod?: "squash" | "merge";
  waitingOn: "ci" | "branch_update";
  headSha: string | null;
  batchStartedAtMs?: number;
}): Promise<void> {
  try {
    await upsertMergeIntent(database, maintainerId, repository.id, {
      prNumber: pullRequestNumber,
      chatId,
      reviewOverride,
      waitingOn,
      githubPullRequestId: githubPullRequestId ?? null,
      mergeMethod: mergeMethod ?? null,
      lastHeadSha: headSha,
      batchStartedAtMs: batchStartedAtMs ?? 0,
      ttlMs: MERGE_INTENT_TTL_MS
    });
  } catch (error) {
    // A merge that cannot be queued must still report its immediate outcome truthfully,
    // so recording failures are logged rather than surfaced as a merge failure.
    console.error(JSON.stringify({
      log: "merge_intent_record_failed",
      repository: repository.full_name,
      pullRequestNumber,
      message: error instanceof Error ? error.message : "unknown_error"
    }));
  }
}

/**
 * Called after any successful merge. The merge advanced the base branch, so under a strict
 * "branches must be up to date" ruleset every other queued PR just went stale. Refreshing
 * their branches here regenerates their CI runs, and those webhooks resume them - which is
 * what carries the queue forward with no scheduler and no maintainer intervention.
 */
export async function kickPendingMergeIntents({
  database,
  maintainerId,
  repository,
  excludePrNumber,
  installationToken,
  telegramToken,
  chatIdFallback,
  githubFetcher,
  telegramFetcher,
  now = new Date()
}: {
  database: D1Database;
  maintainerId: number;
  repository: RepositoryRow;
  excludePrNumber: number;
  installationToken: string;
  telegramToken: string;
  chatIdFallback: number;
  githubFetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
  now?: Date;
}): Promise<void> {
  let intents: MergeIntentRow[];

  try {
    intents = await listPendingMergeIntents(database, maintainerId, repository.id);
  } catch (error) {
    console.error(JSON.stringify({
      log: "merge_intent_kick_list_failed",
      repository: repository.full_name,
      message: error instanceof Error ? error.message : "unknown_error"
    }));
    return;
  }

  const expiryCutoff = now.getTime();
  const candidates = intents
    .filter((intent) => intent.pr_number !== excludePrNumber)
    .filter((intent) => Date.parse(intent.expires_at) > expiryCutoff)
    .slice(0, MAX_KICKS_PER_MERGE);

  for (const intent of candidates) {
    // A failure against one PR must never abort the rest of the queue, nor fail the
    // webhook that triggered this cascade.
    try {
      const state = await getGitHubPullRequestState({
        owner: repository.owner,
        repository: repository.name,
        pullRequestNumber: intent.pr_number,
        token: installationToken,
        fetcher: githubFetcher
      });

      if (state.state !== "open") {
        await settleMergeIntent(database, intent.id, "cancelled", `Pull request is ${state.state}.`);
        continue;
      }

      if (state.mergeableState !== "behind") {
        // Still queued, just no longer stale - refresh the tracked SHA so the CI webhook
        // can match it. Deliberately not merging inline: under strict status checks only
        // one PR can be up to date at a time, and inline merging would blow the request budget.
        await recordMergeIntentBranchUpdate(database, intent.id, state.headSha, false);
        continue;
      }

      if (intent.branch_updates >= MAX_BRANCH_UPDATES) {
        await settleMergeIntent(
          database,
          intent.id,
          "failed",
          "Branch update limit reached; the base branch is moving faster than CI can keep up."
        );
        await notifyBestEffort({
          token: telegramToken,
          chatId: intent.chat_id === 0 ? chatIdFallback : intent.chat_id,
          text:
            "⚠️ Gave up on " + repository.full_name + " #" + intent.pr_number +
            "\nIts branch fell behind " + MAX_BRANCH_UPDATES + " times without landing. Merge it manually or ask me again.",
          fetcher: telegramFetcher
        });
        continue;
      }

      await updateGitHubPullRequestBranch({
        owner: repository.owner,
        repository: repository.name,
        pullRequestNumber: intent.pr_number,
        token: installationToken,
        expectedHeadSha: state.headSha,
        fetcher: githubFetcher
      });
      await recordMergeIntentBranchUpdate(database, intent.id, state.headSha);
    } catch (error) {
      console.error(JSON.stringify({
        log: "merge_intent_kick_failed",
        repository: repository.full_name,
        pullRequestNumber: intent.pr_number,
        message: error instanceof Error ? error.message : "unknown_error"
      }));
    }
  }
}

/**
 * Sends one closing summary when the queue for a repository has fully drained, so a long
 * unattended run ends with a single legible result instead of silence.
 */
export async function maybeSendQueueSummary({
  database,
  maintainerId,
  repository,
  chatId,
  telegramToken,
  telegramFetcher
}: {
  database: D1Database;
  maintainerId: number;
  repository: RepositoryRow;
  chatId: number;
  telegramToken: string;
  telegramFetcher?: typeof fetch;
}): Promise<void> {
  try {
    const pending = await listPendingMergeIntents(database, maintainerId, repository.id, 1);
    if (pending.length > 0) {
      return;
    }

    const recent = await listRecentMergeIntents(database, maintainerId, repository.id, MERGE_INTENT_TTL_MS);
    const merged = recent.filter((intent) => intent.state === "merged").map((intent) => intent.pr_number);
    const failed = recent.filter((intent) => intent.state === "failed").map((intent) => intent.pr_number);
    const cancelled = recent.filter((intent) => intent.state === "cancelled").map((intent) => intent.pr_number);

    if (merged.length + failed.length + cancelled.length < 2) {
      // A single PR already reported its own outcome; a summary would just repeat it.
      return;
    }

    await notifyBestEffort({
      token: telegramToken,
      chatId,
      text: formatTelegramMergeQueueSummary({
        repository: repository.full_name,
        merged,
        failed,
        cancelled
      }),
      fetcher: telegramFetcher
    });
  } catch (error) {
    console.error(JSON.stringify({
      log: "merge_intent_summary_failed",
      repository: repository.full_name,
      message: error instanceof Error ? error.message : "unknown_error"
    }));
  }
}

export async function notifyBestEffort({
  token,
  chatId,
  text,
  fetcher,
  database,
  repoId,
  pullRequestNumber
}: {
  token: string;
  chatId: number;
  text: string;
  fetcher?: typeof fetch;
  database?: D1Database;
  repoId?: number;
  pullRequestNumber?: number;
}): Promise<void> {
  try {
    // When the PR's review was requested from a Telegram group, that group hears the
    // outcome too - otherwise it only ever learns that a review started.
    if (database !== undefined && repoId !== undefined && pullRequestNumber !== undefined) {
      await sendPullRequestNotification({
        database,
        token,
        maintainerTelegramUserId: chatId,
        repoId,
        pullRequestNumber,
        text,
        telegramFetcher: fetcher
      });
      return;
    }
    await sendTelegramMessage({ token, chatId, text, fetcher });
  } catch (error) {
    console.error(JSON.stringify({
      log: "merge_intent_notification_failed",
      message: error instanceof Error ? error.message : "unknown_error"
    }));
  }
}
