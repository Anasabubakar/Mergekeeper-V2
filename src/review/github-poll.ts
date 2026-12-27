import {
  findPullRequestEventByNumber,
  listAllActiveRepositoriesForPolling,
  updateRepositoryLastPolledAt
} from "../db/operations.ts";
import { createGitHubInstallationToken } from "../github/app-auth.ts";
import { listGitHubOpenPullRequests } from "../github/pull-request-client.ts";
import { reviewPullRequestOnDemand } from "../github/webhook.ts";

/** Bounds the GitHub calls one run can make, mirroring the reconcile sweep's caps. */
const MAX_POLL_REPOSITORIES_PER_RUN = 15;
const MAX_MISSED_PER_REPOSITORY = 5;
const MAX_MISSED_PULL_REQUESTS_PER_RUN = 20;

/**
 * Statuses that mean the review already ran to a conclusion for some commit. Only these
 * are worth re-reviewing on a new head: the rest are waiting on a human decision, and
 * re-triggering them would just repeat an escalation the maintainer has already seen.
 */
const REVIEWED_STATUSES = new Set(["reviewed", "awaiting_ci", "needs_changes", "out_of_scope"]);

type PollEnv = Pick<
  Env,
  "DB" | "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY" | "GITHUB_WEBHOOK_SECRET" | "AI_CONFIG_ENCRYPTION_KEY" | "TELEGRAM_BOT_TOKEN"
> &
  Partial<Pick<Env, "KV" | "GITHUB_APP_SLUG">>;

/**
 * Catches PRs the webhooks never told us about.
 *
 * The reconcile sweep only revisits work already recorded in D1, so a dropped `opened`
 * delivery leaves a PR invisible forever, and a dropped `synchronize` leaves a review
 * pinned to a commit the contributor has already replaced. This asks GitHub what is
 * actually open and reviews whatever the webhook missed.
 */
export async function pollForMissedPullRequestUpdates(
  env: PollEnv,
  dependencies: {
    githubFetcher?: typeof fetch;
    allowRepository?: (fullName: string, token: string) => Promise<boolean>;
    aiFetcher?: typeof fetch;
    telegramFetcher?: typeof fetch;
    now?: Date;
  } = {}
): Promise<{ repositoriesPolled: number; missedPullRequests: number }> {
  const now = dependencies.now ?? new Date();
  const repositories = await listAllActiveRepositoriesForPolling(env.DB, MAX_POLL_REPOSITORIES_PER_RUN);
  // One token per installation, not per repository: a maintainer with many repos under one
  // installation would otherwise mint the same token over and over.
  const installationTokens = new Map<number, string>();
  let repositoriesPolled = 0;
  let missedPullRequests = 0;

  for (const repository of repositories) {
    if (missedPullRequests >= MAX_MISSED_PULL_REQUESTS_PER_RUN) {
      break;
    }

    try {
      let token = installationTokens.get(repository.github_installation_id);

      if (token === undefined) {
        const minted = await createGitHubInstallationToken({
          appId: env.GITHUB_APP_ID,
          installationId: repository.github_installation_id,
          privateKey: env.GITHUB_APP_PRIVATE_KEY,
          fetcher: dependencies.githubFetcher
        });
        token = minted.token;
        installationTokens.set(repository.github_installation_id, token);
      }

      if (dependencies.allowRepository && !(await dependencies.allowRepository(repository.full_name, token))) continue;
      const openPullRequests = await listGitHubOpenPullRequests({
        owner: repository.owner,
        repository: repository.name,
        token,
        fetcher: dependencies.githubFetcher
      });

      let missedHere = 0;

      for (const pullRequest of openPullRequests) {
        if (missedHere >= MAX_MISSED_PER_REPOSITORY || missedPullRequests >= MAX_MISSED_PULL_REQUESTS_PER_RUN) {
          break;
        }

        if (pullRequest.draft) {
          continue;
        }

        const event = await findPullRequestEventByNumber(
          env.DB,
          repository.maintainer_id,
          repository.id,
          pullRequest.number
        );

        if (!isMissedPullRequest(event, pullRequest.headSha)) {
          continue;
        }

        console.log(
          JSON.stringify({
            log: "github_poll_missed_pull_request",
            repository: repository.full_name,
            pullRequestNumber: pullRequest.number,
            reason: event === null ? "never_seen" : "stale_head",
            headSha: pullRequest.headSha
          })
        );

        await reviewPullRequestOnDemand({
          env,
          repository: {
            owner: repository.owner,
            name: repository.name,
            fullName: repository.full_name,
            repositoryId: repository.github_repository_id,
            installationId: repository.github_installation_id
          },
          pullRequestNumber: pullRequest.number,
          delivery: `poll:${repository.id}:${pullRequest.number}:${pullRequest.headSha}`,
          githubFetcher: dependencies.githubFetcher,
          aiFetcher: dependencies.aiFetcher,
          telegramFetcher: dependencies.telegramFetcher
        });

        missedHere += 1;
        missedPullRequests += 1;
      }

      repositoriesPolled += 1;
    } catch (error) {
      console.error(
        JSON.stringify({
          log: "github_poll_repository_failed",
          repositoryId: repository.id,
          message: error instanceof Error ? error.message : "unknown_error"
        })
      );
    } finally {
      // Advance the cursor even when the poll failed, so one broken repository cannot
      // block every repository behind it in the rotation.
      await updateRepositoryLastPolledAt(env.DB, repository.id, now).catch(() => undefined);
    }
  }

  return { repositoriesPolled, missedPullRequests };
}

export function isMissedPullRequest(
  event: { status: string; last_reviewed_head_sha: string | null } | null,
  headSha: string
): boolean {
  // Never seen: the opened delivery was missed entirely.
  if (event === null) {
    return true;
  }

  // Reviewed once, but the contributor has pushed since and no synchronize arrived.
  return REVIEWED_STATUSES.has(event.status) && event.last_reviewed_head_sha !== headSha;
}
