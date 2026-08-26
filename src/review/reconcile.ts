import {
  findRepositoryByGitHubId,
  listPendingMergeIntents,
  listRepositoriesWithPendingMergeIntents,
  listStalledAwaitingCiPullRequests
} from "../db/operations.ts";
import { createGitHubInstallationToken } from "../github/app-auth.ts";
import { evaluateMergeDecision } from "./merge-decision.ts";
import { resumeMergeIntent } from "./merge-intent-resume.ts";

/** How long a reviewed PR may sit at awaiting_ci before the sweep re-checks it itself. */
const STALLED_AFTER_MS = 10 * 60 * 1000;
const MAX_REPOSITORIES_PER_RUN = 10;
const MAX_INTENTS_PER_REPOSITORY = 5;
const MAX_STALLED_PER_RUN = 10;

type ReconcileEnv = Pick<Env, "DB" | "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY" | "TELEGRAM_BOT_TOKEN">;

/**
 * Safety net for the webhook-driven pipeline. Webhooks do the real work, but a delivery can
 * be missed, arrive out of order, or land before the intent that needed it was written - and
 * then a queued merge waits forever with green CI. This sweep re-checks that work on a
 * schedule so nothing stays stuck waiting for an event that already happened.
 *
 * It does not poll GitHub for PRs: it only revisits work MergeKeeper already knows is
 * outstanding, so an idle account costs two indexed D1 reads per run and no GitHub calls.
 */
export async function reconcilePendingWork(
  env: ReconcileEnv,
  dependencies: { githubFetcher?: typeof fetch; telegramFetcher?: typeof fetch; now?: Date } = {}
): Promise<{ resumedIntents: number; recheckedPullRequests: number }> {
  const now = dependencies.now ?? new Date();
  let resumedIntents = 0;
  let recheckedPullRequests = 0;

  const repositories = await listRepositoriesWithPendingMergeIntents(
    env.DB,
    MAX_REPOSITORIES_PER_RUN,
    now
  );

  for (const entry of repositories) {
    try {
      const repository = await findRepositoryByGitHubId(
        env.DB,
        entry.maintainer_id,
        entry.github_repository_id
      );
      if (repository === null) {
        continue;
      }

      const intents = await listPendingMergeIntents(
        env.DB,
        entry.maintainer_id,
        entry.repo_id,
        MAX_INTENTS_PER_REPOSITORY
      );

      for (const intent of intents) {
        // resumeMergeIntent applies its own throttle and attempt claim, so a sweep that
        // overlaps a live webhook cannot double-merge or burn the attempt budget.
        await resumeMergeIntent({
          database: env.DB,
          maintainerId: entry.maintainer_id,
          repository,
          intent,
          telegramToken: env.TELEGRAM_BOT_TOKEN,
          githubAppId: env.GITHUB_APP_ID,
          githubPrivateKey: env.GITHUB_APP_PRIVATE_KEY,
          githubFetcher: dependencies.githubFetcher,
          telegramFetcher: dependencies.telegramFetcher,
          now
        });
        resumedIntents += 1;
      }
    } catch (error) {
      console.error(JSON.stringify({
        log: "reconcile_merge_intent_failed",
        repositoryId: entry.repo_id,
        message: error instanceof Error ? error.message : "unknown_error"
      }));
    }
  }

  const stalled = await listStalledAwaitingCiPullRequests(
    env.DB,
    new Date(now.getTime() - STALLED_AFTER_MS),
    MAX_STALLED_PER_RUN
  );

  for (const pullRequest of stalled) {
    try {
      const repository = await findRepositoryByGitHubId(
        env.DB,
        pullRequest.maintainer_id,
        pullRequest.github_repository_id
      );
      if (repository === null) {
        continue;
      }

      const installationToken = await createGitHubInstallationToken({
        appId: env.GITHUB_APP_ID,
        installationId: repository.github_installation_id,
        privateKey: env.GITHUB_APP_PRIVATE_KEY,
        fetcher: dependencies.githubFetcher
      });

      await evaluateMergeDecision({
        database: env.DB,
        maintainerId: pullRequest.maintainer_id,
        repository,
        pullRequest,
        deliveryId: `reconcile:${pullRequest.repo_id}:${pullRequest.pr_number}:${now.getTime()}`,
        installationToken: installationToken.token,
        telegramUserId: pullRequest.telegram_user_id,
        telegramToken: env.TELEGRAM_BOT_TOKEN,
        githubFetcher: dependencies.githubFetcher,
        telegramFetcher: dependencies.telegramFetcher
      });
      recheckedPullRequests += 1;
    } catch (error) {
      console.error(JSON.stringify({
        log: "reconcile_awaiting_ci_failed",
        repositoryId: pullRequest.repo_id,
        pullRequestNumber: pullRequest.pr_number,
        message: error instanceof Error ? error.message : "unknown_error"
      }));
    }
  }

  return { resumedIntents, recheckedPullRequests };
}
