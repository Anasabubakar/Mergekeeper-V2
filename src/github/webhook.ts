import { verifyGitHubWebhookSignature } from "./webhook-signature.ts";
import { findActiveInstallationOwner } from "../db/onboarding.ts";
import {
  claimTelegramNotification,
  deactivateInstallationRepositories,
  findIssueControl,
  findIssueAssignment,
  findPendingMergeIntent,
  findPendingMergeIntentByHeadSha,
  findPullRequestControl,
  findPullRequestEvent,
  findPullRequestEventByHeadSha,
  findRepositoryByGitHubId,
  listAgentMemory,
  recordMergeIntentBranchUpdate,
  settleMergeIntent,
  synchronizeInstallationRepositories,
  upsertPullRequestEvent,
  upsertRepository,
  type InstallationRepositoryInput,
  type MergeIntentRow,
  type PullRequestEventRow
} from "../db/operations.ts";
import { loadAiProviderConfig } from "../db/ai-provider.ts";
import { determineAssignmentStatus } from "../review/assignment-status.ts";
import {
  fingerprintNotification,
  formatTelegramNewPr,
  formatTelegramOutOfScope,
  formatTelegramReviewOutcome
} from "../messages/templates.ts";
import {
  AiProviderError,
  reviewPullRequest,
  type PullRequestReviewResult
} from "../review/llm-review.ts";
import { evaluateMergeDecision, type MergeDecisionOutcome } from "../review/merge-decision.ts";
import { kickPendingMergeIntents, recordMergeIntent } from "../review/merge-intent.ts";
import { resumeMergeIntent } from "../review/merge-intent-resume.ts";
import { sendTelegramMessage } from "../telegram/bot-api.ts";
import { createGitHubInstallationToken } from "./app-auth.ts";
import { isDependencyBotHandle } from "./dependency-bot.ts";
import { getGitHubIssue, type GitHubIssue } from "./issue-client.ts";
import { extractLinkedIssueNumbers } from "./linked-issues.ts";
import { getGitHubPullRequestDiff, getGitHubPullRequestReviewContext } from "./pull-request-client.ts";
import {
  createGitHubPullRequestReview,
  upsertGitHubIssueComment
} from "./review-client.ts";

const MAX_GITHUB_PAYLOAD_BYTES = 25 * 1024 * 1024;
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
} as const;

const SUPPORTED_EVENTS = [
  "check_run",
  "check_suite",
  "installation",
  "installation_repositories",
  "issue_comment",
  "issues",
  "ping",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "status",
  "workflow_job",
  "workflow_run"
] as const;

const REVIEWABLE_PULL_REQUEST_ACTIONS = [
  "edited",
  "opened",
  "ready_for_review",
  "reopened",
  "synchronize"
] as const;

const CI_EVENTS = ["check_run", "check_suite", "status", "workflow_job", "workflow_run"] as const;

type GitHubWebhookEnv = Pick<Env, "GITHUB_WEBHOOK_SECRET"> &
  Partial<
    Pick<
      Env,
      | "DB"
      | "AI_CONFIG_ENCRYPTION_KEY"
      | "GITHUB_APP_ID"
      | "GITHUB_APP_PRIVATE_KEY"
      | "KV"
      | "TELEGRAM_BOT_TOKEN"
    >
  >;

export interface GitHubWebhookDependencies {
  aiFetcher?: typeof fetch;
  githubFetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
  waitUntil?: (promise: Promise<void>) => void;
}

export async function reviewPullRequestOnDemand({
  env,
  repository,
  pullRequestNumber,
  delivery,
  githubFetcher,
  aiFetcher,
  telegramFetcher
}: {
  env: GitHubWebhookEnv;
  repository: { owner: string; name: string; fullName: string; repositoryId: number; installationId: number };
  pullRequestNumber: number;
  delivery: string;
  githubFetcher?: typeof fetch;
  aiFetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
}): Promise<void> {
  if (env.GITHUB_APP_ID === undefined || env.GITHUB_APP_PRIVATE_KEY === undefined) throw new Error("GitHub App authentication is unavailable");
  const installationToken = await createGitHubInstallationToken({ appId: env.GITHUB_APP_ID, installationId: repository.installationId, privateKey: env.GITHUB_APP_PRIVATE_KEY, fetcher: githubFetcher });
  const pullRequest = await getGitHubPullRequestReviewContext({ owner: repository.owner, repository: repository.name, pullRequestNumber, token: installationToken.token, fetcher: githubFetcher });
  await handlePullRequestEvent({
    // Manual reviews must be fresh even when the current head was reviewed before.
    action: "edited",
    installation: { id: repository.installationId },
    repository: { id: repository.repositoryId, name: repository.name, full_name: repository.fullName, owner: { login: repository.owner } },
    pull_request: { id: pullRequest.id, number: pullRequest.number, title: pullRequest.title, body: pullRequest.body, user: { login: pullRequest.userLogin, id: pullRequest.userId }, head: { sha: pullRequest.headSha }, base: { ref: pullRequest.baseRef } }
  }, env, delivery, aiFetcher, githubFetcher, telegramFetcher);
}

export async function handleGitHubWebhook(
  request: Request,
  env: GitHubWebhookEnv,
  dependencies: GitHubWebhookDependencies = {}
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "POST" });
  }

  const contentType = request.headers.get("content-type");

  if (contentType === null || !contentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse({ error: "unsupported_media_type" }, 415);
  }

  const event = request.headers.get("x-github-event");
  const delivery = request.headers.get("x-github-delivery");

  if (event === null || delivery === null) {
    return jsonResponse({ error: "missing_github_headers" }, 400);
  }

  const body = await readRequestBody(request, MAX_GITHUB_PAYLOAD_BYTES);

  if (body === null) {
    return jsonResponse({ error: "payload_too_large" }, 413);
  }

  const signatureIsValid = await verifyGitHubWebhookSignature({
    payload: body,
    secret: env.GITHUB_WEBHOOK_SECRET,
    signature: request.headers.get("x-hub-signature-256")
  });

  if (!signatureIsValid) {
    return jsonResponse({ error: "invalid_signature" }, 401);
  }

  const payload = parseJson(body);

  if (payload === null) {
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  const handled = isSupportedEvent(event);
  const metadata = getWebhookMetadata(payload);

  console.log(
    JSON.stringify({
      log: "github_webhook_received",
      delivery,
      event,
      handled,
      ...metadata
    })
  );

  if (handled && event === "pull_request") {
    const processing = handlePullRequestEvent(
      payload,
      env,
      delivery,
      dependencies.aiFetcher,
      dependencies.githubFetcher,
      dependencies.telegramFetcher
    ).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          log: "github_pull_request_processing_failed",
          delivery,
          message: error instanceof Error ? error.message : "unknown_error"
        })
      );
    });

    if (dependencies.waitUntil === undefined) {
      await processing;
    } else {
      dependencies.waitUntil(processing);
    }
  }

  if (handled && event === "pull_request" && payload.action === "closed") {
    const processing = handlePullRequestClosedEvent(
      payload,
      env,
      dependencies.githubFetcher,
      dependencies.telegramFetcher
    ).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          log: "github_pull_request_closed_processing_failed",
          delivery,
          message: error instanceof Error ? error.message : "unknown_error"
        })
      );
    });

    if (dependencies.waitUntil === undefined) {
      await processing;
    } else {
      dependencies.waitUntil(processing);
    }
  }

  if (handled && (event === "installation" || event === "installation_repositories")) {
    const processing = handleInstallationRepositoriesEvent(payload, env).catch(
      (error: unknown) => {
        console.error(
          JSON.stringify({
            log: "github_repository_inventory_failed",
            delivery,
            event,
            message: error instanceof Error ? error.message : "unknown_error"
          })
        );
      }
    );

    if (dependencies.waitUntil === undefined) {
      await processing;
    } else {
      dependencies.waitUntil(processing);
    }
  }

  if (handled && isCiEvent(event)) {
    const processing = handleCiEvent(
      event,
      payload,
      env,
      delivery,
      dependencies.githubFetcher,
      dependencies.telegramFetcher
    ).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          log: "github_ci_event_processing_failed",
          delivery,
          event,
          message: error instanceof Error ? error.message : "unknown_error"
        })
      );
    });

    if (dependencies.waitUntil === undefined) {
      await processing;
    } else {
      dependencies.waitUntil(processing);
    }
  }

  return jsonResponse({ accepted: true, delivery, event, handled }, 202);
}

async function handleInstallationRepositoriesEvent(
  payload: Record<string, unknown>,
  env: GitHubWebhookEnv
): Promise<void> {
  if (env.DB === undefined) {
    return;
  }

  const action = stringValue(payload.action);
  const installation = isRecord(payload.installation) ? payload.installation : null;
  const installationId = numberValue(installation?.id);

  if (installationId === null) {
    return;
  }

  const installationOwner = await findActiveInstallationOwner(env.DB, installationId);

  if (installationOwner === null) {
    return;
  }

  if (action === "created" || action === "new_permissions_accepted") {
    await synchronizeInstallationRepositories(
      env.DB,
      installationOwner.maintainerId,
      installationId,
      parseInstallationRepositories(payload.repositories, installationId)
    );
    return;
  }

  if (action === "added") {
    const repositories = parseInstallationRepositories(payload.repositories_added, installationId);

    for (const repository of repositories) {
      await upsertRepository(env.DB, installationOwner.maintainerId, repository);
    }
    return;
  }

  if (action === "removed") {
    await deactivateInstallationRepositories(
      env.DB,
      installationOwner.maintainerId,
      installationId,
      parseInstallationRepositoryIds(payload.repositories_removed)
    );
  }
}

function parseInstallationRepositories(
  value: unknown,
  installationId: number
): InstallationRepositoryInput[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.map((item) => {
    const repository = isRecord(item) ? item : null;
    const owner = isRecord(repository?.owner) ? repository.owner : null;
    const repositoryId = numberValue(repository?.id);
    const name = stringValue(repository?.name);
    const fullName = stringValue(repository?.full_name);
    const ownerLogin = stringValue(owner?.login);

    if (
      repositoryId === null ||
      name === null ||
      fullName === null ||
      ownerLogin === null ||
      fullName.toLowerCase() !== `${ownerLogin}/${name}`.toLowerCase()
    ) {
      throw new TypeError("GitHub installation repository payload was malformed");
    }

    return {
      repositoryId,
      installationId,
      owner: ownerLogin,
      name,
      fullName
    };
  });
}

function parseInstallationRepositoryIds(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.map((item) => {
    const repository = isRecord(item) ? item : null;
    const repositoryId = numberValue(repository?.id);

    if (repositoryId === null) {
      throw new TypeError("GitHub removed repository payload was malformed");
    }

    return repositoryId;
  });
}

async function handleCiEvent(
  event: (typeof CI_EVENTS)[number],
  payload: Record<string, unknown>,
  env: GitHubWebhookEnv,
  delivery: string,
  githubFetcher?: typeof fetch,
  telegramFetcher?: typeof fetch
): Promise<void> {
  if (
    env.DB === undefined ||
    env.GITHUB_APP_ID === undefined ||
    env.GITHUB_APP_PRIVATE_KEY === undefined ||
    env.TELEGRAM_BOT_TOKEN === undefined
  ) {
    return;
  }

  const repository = isRecord(payload.repository) ? payload.repository : null;
  const installation = isRecord(payload.installation) ? payload.installation : null;
  const repositoryId = numberValue(repository?.id);
  const installationId = numberValue(installation?.id);
  const headSha = getCiHeadSha(event, payload);

  if (repositoryId === null || installationId === null || headSha === null) {
    return;
  }

  const installationOwner = await findActiveInstallationOwner(env.DB, installationId);

  if (installationOwner === null) {
    return;
  }

  const repositoryRow = await findRepositoryByGitHubId(
    env.DB,
    installationOwner.maintainerId,
    repositoryId
  );

  if (repositoryRow === null) {
    return;
  }

  // A queued merge outranks the review-status gate: the maintainer already decided, so a
  // PR parked at missing_linked_issue must still be finished when its CI goes green.
  let intent: MergeIntentRow | null = null;
  for (const candidate of getCiPullRequestNumbers(event, payload)) {
    intent = await findPendingMergeIntent(
      env.DB,
      installationOwner.maintainerId,
      repositoryRow.id,
      candidate
    );
    if (intent !== null) {
      break;
    }
  }

  if (intent === null) {
    // Fork PRs and `status` events carry no pull_requests[], so fall back to the head SHA
    // persisted when the branch was last updated.
    intent = await findPendingMergeIntentByHeadSha(
      env.DB,
      installationOwner.maintainerId,
      repositoryRow.id,
      headSha
    );
  }

  const pullRequest = await findPullRequestEventByHeadSha(
    env.DB,
    installationOwner.maintainerId,
    repositoryRow.id,
    headSha
  );
  const hasAutomaticPath = pullRequest !== null && pullRequest.status === "awaiting_ci";

  if (intent === null && !hasAutomaticPath) {
    return;
  }

  const deliveryKey = "github:delivery:" + delivery;
  if (env.KV !== undefined && (await env.KV.get(deliveryKey)) !== null) {
    return;
  }

  if (env.KV !== undefined) {
    await env.KV.put(deliveryKey, "processing", { expirationTtl: 7 * 24 * 60 * 60 });
  }

  try {
    if (intent !== null) {
      await resumeMergeIntent({
        database: env.DB,
        maintainerId: installationOwner.maintainerId,
        repository: repositoryRow,
        intent,
        telegramToken: env.TELEGRAM_BOT_TOKEN,
        githubAppId: env.GITHUB_APP_ID,
        githubPrivateKey: env.GITHUB_APP_PRIVATE_KEY,
        githubFetcher,
        telegramFetcher
      });
    } else if (pullRequest !== null) {
      const installationToken = await createGitHubInstallationToken({
        appId: env.GITHUB_APP_ID,
        installationId,
        privateKey: env.GITHUB_APP_PRIVATE_KEY,
        fetcher: githubFetcher
      });
      await evaluateMergeDecision({
        database: env.DB,
        maintainerId: installationOwner.maintainerId,
        repository: repositoryRow,
        pullRequest,
        deliveryId: delivery,
        installationToken: installationToken.token,
        telegramUserId: installationOwner.telegramUserId,
        telegramToken: env.TELEGRAM_BOT_TOKEN,
        githubFetcher,
        telegramFetcher
      });
    }
    await completeDelivery(env.KV, deliveryKey);
  } catch (error) {
    if (env.KV !== undefined) {
      await env.KV.delete(deliveryKey);
    }

    throw error;
  }
}

/**
 * A merge performed outside MergeKeeper (a maintainer clicking Merge, say) moves the base
 * branch just the same, so the queue has to be refreshed from here too. Kept separate from
 * REVIEWABLE_PULL_REQUEST_ACTIONS so closing a PR never triggers a full LLM review.
 */
async function handlePullRequestClosedEvent(
  payload: Record<string, unknown>,
  env: GitHubWebhookEnv,
  githubFetcher?: typeof fetch,
  telegramFetcher?: typeof fetch
): Promise<void> {
  if (
    env.DB === undefined ||
    env.GITHUB_APP_ID === undefined ||
    env.GITHUB_APP_PRIVATE_KEY === undefined ||
    env.TELEGRAM_BOT_TOKEN === undefined
  ) {
    return;
  }

  const pullRequest = isRecord(payload.pull_request) ? payload.pull_request : null;
  const repository = isRecord(payload.repository) ? payload.repository : null;
  const installation = isRecord(payload.installation) ? payload.installation : null;
  const repositoryId = numberValue(repository?.id);
  const installationId = numberValue(installation?.id);
  const pullRequestNumber = numberValue(pullRequest?.number);
  const merged = pullRequest?.merged === true;

  if (repositoryId === null || installationId === null || pullRequestNumber === null) {
    return;
  }

  const installationOwner = await findActiveInstallationOwner(env.DB, installationId);
  if (installationOwner === null) {
    return;
  }

  const repositoryRow = await findRepositoryByGitHubId(
    env.DB,
    installationOwner.maintainerId,
    repositoryId
  );
  if (repositoryRow === null) {
    return;
  }

  const intent = await findPendingMergeIntent(
    env.DB,
    installationOwner.maintainerId,
    repositoryRow.id,
    pullRequestNumber
  );
  if (intent !== null) {
    await settleMergeIntent(
      env.DB,
      intent.id,
      merged ? "merged" : "cancelled",
      merged ? null : "Pull request was closed without merging."
    );
  }

  if (!merged) {
    return;
  }

  const installationToken = await createGitHubInstallationToken({
    appId: env.GITHUB_APP_ID,
    installationId,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    fetcher: githubFetcher
  });
  await kickPendingMergeIntents({
    database: env.DB,
    maintainerId: installationOwner.maintainerId,
    repository: repositoryRow,
    excludePrNumber: pullRequestNumber,
    installationToken: installationToken.token,
    telegramToken: env.TELEGRAM_BOT_TOKEN,
    chatIdFallback: installationOwner.telegramUserId,
    githubFetcher,
    telegramFetcher
  });
}

/**
 * check_run, check_suite and workflow_run all name the PRs they belong to, which is far
 * more reliable than matching a head SHA against a column that may never have been set.
 */
function getCiPullRequestNumbers(
  event: (typeof CI_EVENTS)[number],
  payload: Record<string, unknown>
): number[] {
  const container = isRecord(payload[event]) ? payload[event] : null;

  if (container === null || !Array.isArray(container.pull_requests)) {
    return [];
  }

  return container.pull_requests
    .map((item) => numberValue(isRecord(item) ? item.number : null))
    .filter((value): value is number => value !== null);
}

async function handlePullRequestEvent(
  payload: Record<string, unknown>,
  env: GitHubWebhookEnv,
  delivery: string,
  aiFetcher?: typeof fetch,
  githubFetcher?: typeof fetch,
  telegramFetcher?: typeof fetch
): Promise<void> {
  if (
    !isReviewablePullRequestAction(payload.action) ||
    env.DB === undefined ||
    env.TELEGRAM_BOT_TOKEN === undefined
  ) {
    return;
  }

  const action = payload.action;

  const pullRequest = isRecord(payload.pull_request) ? payload.pull_request : null;
  const repository = isRecord(payload.repository) ? payload.repository : null;
  const installation = isRecord(payload.installation) ? payload.installation : null;
  const repositoryOwner = isRecord(repository?.owner) ? repository.owner : null;
  const user = isRecord(pullRequest?.user) ? pullRequest.user : null;
  const head = isRecord(pullRequest?.head) ? pullRequest.head : null;
  const base = isRecord(pullRequest?.base) ? pullRequest.base : null;
  const repositoryId = numberValue(repository?.id);
  const installationId = numberValue(installation?.id);
  const pullRequestId = numberValue(pullRequest?.id);
  const pullRequestNumber = numberValue(pullRequest?.number);
  const fullName = stringValue(repository?.full_name);
  const owner = stringValue(repositoryOwner?.login);
  const name = stringValue(repository?.name);
  const openerHandle = stringValue(user?.login);
  const openerGitHubId = numberValue(user?.id);
  const pullRequestTitle = stringValue(pullRequest?.title);
  const pullRequestBody = typeof pullRequest?.body === "string" ? pullRequest.body : null;
  const headSha = stringValue(head?.sha);
  const baseRef = stringValue(base?.ref);

  if (
    repositoryId === null ||
    installationId === null ||
    pullRequestId === null ||
    pullRequestNumber === null ||
    fullName === null ||
    owner === null ||
    name === null ||
    openerHandle === null
  ) {
    return;
  }

  const linkedIssueNumbers = extractLinkedIssueNumbers(
    pullRequestBody,
    fullName
  );

  const installationOwner = await findActiveInstallationOwner(env.DB, installationId);

  if (installationOwner === null) {
    return;
  }

  const deliveryKey = "github:delivery:" + delivery;
  if (env.KV !== undefined && (await env.KV.get(deliveryKey)) !== null) {
    return;
  }

  if (env.KV !== undefined) {
    await env.KV.put(deliveryKey, "processing", { expirationTtl: 7 * 24 * 60 * 60 });
  }

  try {
    const repositoryRow = await upsertRepository(env.DB, installationOwner.maintainerId, {
      repositoryId,
      installationId,
      owner,
      name,
      fullName
    });

    // Our own update-branch commit arrives here as a synchronize. Recording the new SHA is
    // what lets the CI webhook find this intent when the payload carries no PR numbers.
    const pendingIntent = await findPendingMergeIntent(
      env.DB,
      installationOwner.maintainerId,
      repositoryRow.id,
      pullRequestNumber
    );
    if (pendingIntent !== null && headSha !== null && pendingIntent.last_head_sha !== headSha) {
      await recordMergeIntentBranchUpdate(env.DB, pendingIntent.id, headSha, false);
    }

    if (linkedIssueNumbers.length === 0) {
      await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
        pullRequestId,
        prNumber: pullRequestNumber,
        openerHandle,
        openerGitHubId,
        status: "missing_linked_issue",
        scopeCheckResult: "needs_maintainer_decision",
        reviewSummary: "No linked issue was found in the pull request description.",
        // Persisted so CI events can find this row by SHA; leaving it NULL is why these
        // PRs used to be unreachable from the CI webhook entirely.
        lastReviewedHeadSha: headSha,
        lastDeliveryId: delivery
      });

      const dependencyBot = isDependencyBotHandle(openerHandle);

      // Standing per-repo policy: dependency bumps never link an issue, so asking every
      // time is pure noise once the maintainer has opted this repository in.
      if (dependencyBot && repositoryRow.dependency_bot_auto === 1) {
        await recordMergeIntent({
          database: env.DB,
          maintainerId: installationOwner.maintainerId,
          repository: repositoryRow,
          pullRequestNumber,
          githubPullRequestId: pullRequestId,
          chatId: installationOwner.telegramUserId,
          reviewOverride: true,
          mergeMethod: repositoryRow.merge_method,
          waitingOn: "ci",
          headSha
        });
        await completeDelivery(env.KV, deliveryKey);
        return;
      }

      const escalation =
        "\u26a0\ufe0f Missing issue \u2014 " +
        fullName +
        " #" +
        pullRequestNumber +
        "\nOpened by: " +
        openerHandle +
        "\nNo linked issue found. The PR remains open and no review or merge action was taken." +
        "\nWhat should I do? Link an issue on GitHub, or reply with a hold, comment, or explicit merge-override instruction." +
        (dependencyBot ? "\nTip: /repo \u2192 dependency PRs: auto lets me merge these on green CI without asking." : "");

      // Already queued means the maintainer has answered this; and MergeKeeper's own
      // update-branch commit fires a synchronize, so an un-deduped send spams itself.
      const shouldNotify = pendingIntent === null && await claimTelegramNotification(
        env.DB,
        installationOwner.maintainerId,
        repositoryRow.id,
        pullRequestNumber,
        "missing_linked_issue",
        fingerprintNotification(escalation)
      );

      if (shouldNotify) {
        await sendTelegramMessage({
          token: env.TELEGRAM_BOT_TOKEN,
          chatId: installationOwner.telegramUserId,
          text: escalation,
          fetcher: telegramFetcher
        });
      }
      await completeDelivery(env.KV, deliveryKey);
      return;
    }

    if (env.GITHUB_APP_ID === undefined || env.GITHUB_APP_PRIVATE_KEY === undefined) {
      throw new Error("GitHub App authentication is unavailable");
    }

    const installationToken = await createGitHubInstallationToken({
      appId: env.GITHUB_APP_ID,
      installationId,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
      fetcher: githubFetcher
    });

    const { resolved: resolvedIssues, failedNumbers } = await resolveLinkedIssues({
      owner,
      name,
      issueNumbers: linkedIssueNumbers,
      token: installationToken.token,
      githubFetcher
    });

    if (resolvedIssues.length === 0) {
      await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
        pullRequestId,
        prNumber: pullRequestNumber,
        ...(linkedIssueNumbers.length === 1 ? { linkedIssueNumber: linkedIssueNumbers[0] } : {}),
        openerHandle,
        openerGitHubId,
        status: "linked_issue_unresolved",
        scopeCheckResult: "reference_is_pull_request",
        reviewSummary: linkedIssueNumbers.length === 1
          ? "The linked number resolves to a pull request, not an issue."
          : "None of the linked numbers (" + linkedIssueNumbers.map((n) => "#" + n).join(", ") + ") resolve to an issue.",
        lastDeliveryId: delivery
      });
      await completeDelivery(env.KV, deliveryKey);
      return;
    }

    // Multiple linked issues are reviewed together against their combined scope
    // instead of blocking on a maintainer pick — the diff is in scope only if it
    // reasonably addresses all of them.
    const issue: GitHubIssue = resolvedIssues.length === 1
      ? resolvedIssues[0]
      : {
          id: resolvedIssues[0].id,
          number: resolvedIssues[0].number,
          state: resolvedIssues[0].state,
          htmlUrl: resolvedIssues[0].htmlUrl,
          title: "Combined scope across " + resolvedIssues.length + " linked issues: " +
            resolvedIssues.map((resolvedIssue) => "#" + resolvedIssue.number).join(", "),
          body: resolvedIssues
            .map((resolvedIssue) => "### Issue #" + resolvedIssue.number + ": " + resolvedIssue.title + "\n\n" + (resolvedIssue.body ?? "(no description)"))
            .join("\n\n---\n\n")
        };
    const additionalIssueNumbers = resolvedIssues.slice(1).map((resolvedIssue) => resolvedIssue.number);

    if (failedNumbers.length > 0) {
      console.log(
        JSON.stringify({
          log: "github_linked_issue_reference_ignored",
          repository: fullName,
          pullRequestNumber,
          ignoredNumbers: failedNumbers
        })
      );
    }

    const assignment = await findIssueAssignment(
      env.DB,
      installationOwner.maintainerId,
      repositoryRow.id,
      issue.number
    );
    const assignmentStatus = determineAssignmentStatus(
      assignment,
      openerHandle,
      openerGitHubId
    );

    if (pullRequestTitle === null || headSha === null || baseRef === null) {
      throw new Error("GitHub pull request review context is incomplete");
    }

    const existingEvent = await findPullRequestEvent(
      env.DB,
      installationOwner.maintainerId,
      repositoryRow.id,
      pullRequestId
    );

    if (
      action !== "edited" &&
      existingEvent?.last_reviewed_head_sha === headSha &&
      isTerminalReviewStatus(existingEvent.status)
    ) {
      if (existingEvent.status === "awaiting_ci") {
        await evaluateMergeDecision({
          database: env.DB,
          maintainerId: installationOwner.maintainerId,
          repository: repositoryRow,
          pullRequest: existingEvent,
          deliveryId: delivery,
          installationToken: installationToken.token,
          telegramUserId: installationOwner.telegramUserId,
          telegramToken: env.TELEGRAM_BOT_TOKEN,
          githubFetcher,
          telegramFetcher
        });
      }

      await completeDelivery(env.KV, deliveryKey);
      return;
    }

    await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
      pullRequestId,
      prNumber: pullRequestNumber,
      linkedIssueId: issue.id,
      linkedIssueNumber: issue.number,
      openerHandle,
      openerGitHubId,
      status: "awaiting_review",
      scopeCheckResult: "pending",
      assignmentStatus,
      lastDeliveryId: delivery
    });

    if (action === "opened") {
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: installationOwner.telegramUserId,
        text: formatTelegramNewPr({
          repository: fullName,
          pullRequestNumber,
          issueNumber: issue.number,
          issueTitle: resolvedIssues[0].title,
          contributor: openerHandle,
          ...(additionalIssueNumbers.length === 0 ? {} : { additionalIssueNumbers })
        }),
        fetcher: telegramFetcher
      });
    }

    const pullRequestControl = await findPullRequestControl(
      env.DB,
      installationOwner.maintainerId,
      repositoryRow.id,
      pullRequestNumber
    );
    if (pullRequestControl?.hold === 1) {
      await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
        pullRequestId,
        prNumber: pullRequestNumber,
        linkedIssueId: issue.id,
        linkedIssueNumber: issue.number,
        openerHandle,
        openerGitHubId,
        status: "held",
        scopeCheckResult: "pending",
        reviewSummary: "Review and merge are paused by the maintainer.",
        assignmentStatus,
        lastDeliveryId: delivery
      });
      await completeDelivery(env.KV, deliveryKey);
      return;
    }

    if (env.AI_CONFIG_ENCRYPTION_KEY === undefined) {
      throw new Error("AI provider credential decryption is unavailable");
    }

    const provider = await loadAiProviderConfig(
      env.DB,
      installationOwner.maintainerId,
      env.AI_CONFIG_ENCRYPTION_KEY
    );

    if (provider === null) {
      await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
        pullRequestId,
        prNumber: pullRequestNumber,
        linkedIssueId: issue.id,
        linkedIssueNumber: issue.number,
        openerHandle,
        openerGitHubId,
        status: "awaiting_ai_provider",
        scopeCheckResult: "pending",
        reviewSummary: "AI provider configuration is required before review.",
        assignmentStatus,
        lastDeliveryId: delivery
      });
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: installationOwner.telegramUserId,
        text:
          "\u26a0\ufe0f Review paused \u2014 " +
          fullName +
          " #" +
          pullRequestNumber +
          "\nAI provider is not configured. Use /ai to connect one.",
        fetcher: telegramFetcher
      });
      await completeDelivery(env.KV, deliveryKey);
      return;
    }

    try {
      const diff = await getGitHubPullRequestDiff({
        owner,
        repository: name,
        pullRequestNumber,
        token: installationToken.token,
        fetcher: githubFetcher
      });

      if (diff.truncated || diff.text.length === 0) {
        const summary = diff.truncated
          ? "The pull request diff is too large for a complete automated review."
          : "The pull request diff is empty, so an automated review cannot be completed.";
        await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
          pullRequestId,
          prNumber: pullRequestNumber,
          linkedIssueId: issue.id,
          linkedIssueNumber: issue.number,
          openerHandle,
          openerGitHubId,
          status: "needs_maintainer_decision",
          scopeCheckResult: "incomplete_diff",
          reviewSummary: summary,
          assignmentStatus,
          lastReviewedHeadSha: headSha,
          lastDeliveryId: delivery
        });
        await sendTelegramMessage({
          token: env.TELEGRAM_BOT_TOKEN,
          chatId: installationOwner.telegramUserId,
          text:
            "\u26a0\ufe0f Needs review \u2014 " +
            fullName +
            " #" +
            pullRequestNumber +
            "\n" +
            summary,
          fetcher: telegramFetcher
        });
        await completeDelivery(env.KV, deliveryKey);
        return;
      }

      const memories = await listAgentMemory(
        env.DB,
        installationOwner.maintainerId,
        repositoryRow.id,
        undefined,
        50
      );
      const issueControl = await findIssueControl(
        env.DB,
        installationOwner.maintainerId,
        repositoryRow.id,
        issue.number
      );
      const review = await reviewPullRequest({
        provider,
        input: {
          repository: fullName,
          reviewStrictness: repositoryRow.review_strictness ?? "standard",
          customGuidance: repositoryRow.custom_guidance,
          issueScopeNote: issueControl?.scope_note ?? null,
          conventions: memories.map((memory) => memory.content),
          issue: {
            number: issue.number,
            title: issue.title,
            body: issue.body
          },
          pullRequest: {
            number: pullRequestNumber,
            title: pullRequestTitle,
            body: pullRequestBody,
            baseRef,
            headSha
          },
          diff: diff.text
        },
        fetcher: aiFetcher
      });

      const reviewedEvent = await applyReviewResult({
        database: env.DB,
        maintainerId: installationOwner.maintainerId,
        repositoryId: repositoryRow.id,
        repository: fullName,
        owner,
        repositoryName: name,
        pullRequestId,
        pullRequestNumber,
        issueId: issue.id,
        issueNumber: issue.number,
        openerHandle,
        openerGitHubId,
        assignmentStatus,
        headSha,
        delivery,
        review,
        installationToken: installationToken.token,
        telegramUserId: installationOwner.telegramUserId,
        telegramToken: env.TELEGRAM_BOT_TOKEN,
        githubFetcher,
        telegramFetcher
      });

      if (reviewedEvent.status === "awaiting_ci") {
        const decision = await evaluateMergeDecision({
          database: env.DB,
          maintainerId: installationOwner.maintainerId,
          repository: repositoryRow,
          pullRequest: reviewedEvent,
          deliveryId: delivery,
          installationToken: installationToken.token,
          telegramUserId: installationOwner.telegramUserId,
          telegramToken: env.TELEGRAM_BOT_TOKEN,
          githubFetcher,
          telegramFetcher
        });
        if (decision !== "merged") {
          await sendTelegramReviewOutcome({
            token: env.TELEGRAM_BOT_TOKEN,
            chatId: installationOwner.telegramUserId,
            repository: fullName,
            pullRequestNumber,
            issueNumber: issue.number,
            reviewSummary: reviewedEvent.review_summary ?? review.summary,
            ciStatus: decision === "ci_failing" ? "failing" : decision === "ci_pending" ? "pending" : decision === "ci_missing" ? "missing" : reviewedEvent.ci_status,
            action: formatReviewDecisionAction(decision),
            fetcher: telegramFetcher
          });
        }
      } else if (reviewedEvent.status === "needs_changes") {
        await sendTelegramReviewOutcome({
          token: env.TELEGRAM_BOT_TOKEN,
          chatId: installationOwner.telegramUserId,
          repository: fullName,
          pullRequestNumber,
          issueNumber: issue.number,
          reviewSummary: reviewedEvent.review_summary ?? review.summary,
          ciStatus: "not_checked",
          action: "Changes were requested on the PR.",
          fetcher: telegramFetcher
        });
      }
    } catch (error) {
      const providerError = error instanceof AiProviderError ? error : null;
      console.error(
        JSON.stringify({
          log: "pull_request_review_failed",
          delivery,
          repository: fullName,
          pullRequestNumber,
          message:
            providerError === null
              ? error instanceof Error
                ? error.message
                : "unknown_error"
              : "ai_provider_review_failed",
          providerStatus: providerError?.status ?? null
        })
      );
      await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
        pullRequestId,
        prNumber: pullRequestNumber,
        linkedIssueId: issue.id,
        linkedIssueNumber: issue.number,
        openerHandle,
        openerGitHubId,
        status: "review_failed",
        scopeCheckResult: "pending",
        reviewSummary: providerError === null
          ? "Automated review failed and requires another event or manual retry."
          : `Automated review failed: ${providerError.message}`,
        assignmentStatus,
        lastDeliveryId: delivery
      });
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: installationOwner.telegramUserId,
        text:
          "\u26a0\ufe0f Review unavailable \u2014 " +
          fullName +
          " #" +
          pullRequestNumber +
          "\n" + (providerError === null ? "Automated review failed." : providerError.message) + " No approval or merge action was taken.",
        fetcher: telegramFetcher
      });
      try {
      await upsertGitHubIssueComment({
        owner,
        repository: name,
        issueNumber: pullRequestNumber,
        token: installationToken.token,
        marker: "<!-- mergekeeper:review-failure -->",
        legacyPrefixes: ["**MergeKeeper review unavailable**"],
        body: "<!-- mergekeeper:review-failure -->\n**MergeKeeper review unavailable**\n\n" + (providerError === null ? "Automated review failed before a verdict was produced." : providerError.message) + "\n\nNo approval or merge action was taken.",
        fetcher: githubFetcher
      });
      } catch (commentError) {
        logReviewActionFailure(fullName, pullRequestNumber, "review_failure_comment", commentError);
      }
    }

    await completeDelivery(env.KV, deliveryKey);
  } catch (error) {
    if (env.KV !== undefined) {
      await env.KV.delete(deliveryKey);
    }

    throw error;
  }
}

async function resolveLinkedIssues({
  owner,
  name,
  issueNumbers,
  token,
  githubFetcher
}: {
  owner: string;
  name: string;
  issueNumbers: number[];
  token: string;
  githubFetcher?: typeof fetch;
}): Promise<{ resolved: GitHubIssue[]; failedNumbers: number[] }> {
  const resolved: GitHubIssue[] = [];
  const failedNumbers: number[] = [];

  for (const issueNumber of issueNumbers) {
    try {
      const issue = await getGitHubIssue({
        owner,
        repository: name,
        issueNumber,
        token,
        fetcher: githubFetcher
      });

      if (issue === null) {
        failedNumbers.push(issueNumber);
      } else {
        resolved.push(issue);
      }
    } catch {
      failedNumbers.push(issueNumber);
    }
  }

  return { resolved, failedNumbers };
}

async function applyReviewResult({
  database,
  maintainerId,
  repositoryId,
  repository,
  owner,
  repositoryName,
  pullRequestId,
  pullRequestNumber,
  issueId,
  issueNumber,
  openerHandle,
  openerGitHubId,
  assignmentStatus,
  headSha,
  delivery,
  review,
  installationToken,
  telegramUserId,
  telegramToken,
  githubFetcher,
  telegramFetcher
}: {
  database: D1Database;
  maintainerId: number;
  repositoryId: number;
  repository: string;
  owner: string;
  repositoryName: string;
  pullRequestId: number;
  pullRequestNumber: number;
  issueId: number;
  issueNumber: number;
  openerHandle: string;
  openerGitHubId: number | null;
  assignmentStatus: string;
  headSha: string;
  delivery: string;
  review: PullRequestReviewResult;
  installationToken: string;
  telegramUserId: number;
  telegramToken: string;
  githubFetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
}): Promise<PullRequestEventRow> {
  const commonState = {
    pullRequestId,
    prNumber: pullRequestNumber,
    linkedIssueId: issueId,
    linkedIssueNumber: issueNumber,
    openerHandle,
    openerGitHubId,
    reviewSummary: review.summary,
    assignmentStatus,
    lastReviewedHeadSha: headSha,
    lastDeliveryId: delivery
  };

  if (review.scope === "out_of_scope") {
    const event = await upsertPullRequestEvent(database, maintainerId, repositoryId, {
      ...commonState,
      status: "out_of_scope",
      scopeCheckResult: "out_of_scope"
    });

    try {
      await upsertGitHubIssueComment({
        owner,
        repository: repositoryName,
        issueNumber: pullRequestNumber,
        token: installationToken,
        marker: "<!-- mergekeeper:out-of-scope -->",
        legacyPrefixes: ["**Needs review**"],
        body: "<!-- mergekeeper:out-of-scope -->\n" +
          (
        "**Needs review**\n\nLinked to `#" +
          issueNumber +
          "`, but the diff does not match the issue scope.\n\n" +
          review.summary +
          "\n\nReviewed commit: `" + headSha + "`."
          ),
        fetcher: githubFetcher
      });
      await sendTelegramMessage({
        token: telegramToken,
        chatId: telegramUserId,
        text: formatTelegramOutOfScope({
          repository,
          pullRequestNumber,
          issueNumber
        }),
        fetcher: telegramFetcher
      });
    } catch (error) {
      logReviewActionFailure(repository, pullRequestNumber, "out_of_scope_notification", error);
    }

    return event;
  }

  if (review.verdict === "needs_changes") {
    const event = await upsertPullRequestEvent(database, maintainerId, repositoryId, {
      ...commonState,
      status: "needs_changes",
      scopeCheckResult: "in_scope"
    });

    try {
      const comment = await upsertGitHubIssueComment({
        owner,
        repository: repositoryName,
        issueNumber: pullRequestNumber,
        token: installationToken,
        marker: "<!-- mergekeeper:needs-changes -->",
        legacyPrefixes: ["**Needs changes**"],
        body: "<!-- mergekeeper:needs-changes -->\n" + formatNeedsChangesReview(review, headSha),
        fetcher: githubFetcher
      });
      if (comment.action === "unchanged") {
        return event;
      }
    } catch (error) {
      logReviewActionFailure(repository, pullRequestNumber, "needs_changes_comment", error);
    }

    try {
      await createGitHubPullRequestReview({
        owner,
        repository: repositoryName,
        pullRequestNumber,
        token: installationToken,
        event: "REQUEST_CHANGES",
        body: formatNeedsChangesReview(review, headSha),
        commitId: headSha,
        fetcher: githubFetcher
      });
    } catch (error) {
      logReviewActionFailure(repository, pullRequestNumber, "request_changes", error);
    }

    return event;
  }

  const event = await upsertPullRequestEvent(database, maintainerId, repositoryId, {
    ...commonState,
    status: "awaiting_ci",
    scopeCheckResult: "in_scope"
  });

  try {
    await upsertGitHubIssueComment({
      owner,
      repository: repositoryName,
      issueNumber: pullRequestNumber,
      token: installationToken,
      marker: "<!-- mergekeeper:review -->",
      legacyPrefixes: ["**MergeKeeper review**"],
      body: "<!-- mergekeeper:review -->\n" + formatCleanReviewComment({
        issueNumber,
        reviewSummary: review.summary,
        headSha
      }),
      fetcher: githubFetcher
    });
  } catch (error) {
    logReviewActionFailure(repository, pullRequestNumber, "clean_review_comment", error);
  }

  return event;
}

function formatCleanReviewComment({ issueNumber, reviewSummary, headSha }: { issueNumber: number; reviewSummary: string; headSha: string }): string {
  return [
    "**MergeKeeper review**",
    "",
    "Scope: **in scope** for linked issue `#" + issueNumber + "`.",
    "Verdict: **clean**",
    "",
    reviewSummary,
    "",
    "Reviewed commit: `" + headSha + "`.",
    "CI and merge eligibility are checked separately."
  ].join("\n");
}

async function sendTelegramReviewOutcome({
  token,
  chatId,
  repository,
  pullRequestNumber,
  issueNumber,
  reviewSummary,
  ciStatus,
  action,
  fetcher
}: {
  token: string;
  chatId: number;
  repository: string;
  pullRequestNumber: number;
  issueNumber: number;
  reviewSummary: string;
  ciStatus: string | null;
  action: string;
  fetcher?: typeof fetch;
}): Promise<void> {
  await sendTelegramMessage({
    token,
    chatId,
    text: formatTelegramReviewOutcome({
      repository,
      pullRequestNumber,
      issueNumber,
      scopeStatus: "in_scope",
      reviewSummary,
      ciStatus: ciStatus === "failing" || ciStatus === "pending" || ciStatus === "missing" || ciStatus === "passing" ? ciStatus : "not_checked",
      action
    }),
    fetcher
  });
}

function formatReviewDecisionAction(decision: MergeDecisionOutcome): string {
  switch (decision) {
    case "ci_failing": return "Waiting for CI to pass before merge.";
    case "ci_pending": return "Waiting for CI to finish before merge.";
    case "ci_missing": return "No CI result was reported; maintainer action is required.";
    case "approved": return "Approved; automatic merging is disabled for this repository.";
    case "held": return "Held by maintainer; no merge action was taken.";
    case "head_changed": return "The PR changed during review; it needs another review.";
    case "merge_conflict": return "Merge conflict detected; update from `main`, resolve the conflicts, and push the fix.";
    case "branch_updating": return "Branch is out-of-date with base; MergeKeeper requested an automatic update and will resume once CI passes on the new commit.";
    case "draft": return "Draft PR; no merge action was taken.";
    case "not_open": return "The PR is no longer open.";
    case "decision_already_claimed": return "Another decision is already processing this PR.";
    default: return "No merge action was taken; maintainer attention is required.";
  }
}

function formatNeedsChangesReview(review: PullRequestReviewResult, headSha: string): string {
  const lines = ["**Needs changes**", "", review.summary];

  if (review.findings.length > 0) {
    lines.push("");

    for (const finding of review.findings) {
      const location =
        finding.path === null
          ? "Review finding"
          : "`" + finding.path + (finding.line === null ? "" : ":" + finding.line) + "`";
      lines.push("- " + location + ": " + finding.message);
    }
  }

  lines.push("", "Reviewed commit: `" + headSha + "`.");

  return lines.join("\n");
}

function logReviewActionFailure(
  repository: string,
  pullRequestNumber: number,
  action: string,
  error: unknown
): void {
  console.error(
    JSON.stringify({
      log: "github_review_action_failed",
      repository,
      pullRequestNumber,
      action,
      message: error instanceof Error ? error.message : "unknown_error"
    })
  );
}

async function completeDelivery(kv: KVNamespace | undefined, deliveryKey: string): Promise<void> {
  if (kv !== undefined) {
    await kv.put(deliveryKey, "completed", { expirationTtl: 7 * 24 * 60 * 60 });
  }
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function readRequestBody(request: Request, limit: number): Promise<ArrayBuffer | null> {
  const declaredLength = request.headers.get("content-length");

  if (declaredLength !== null) {
    const parsedLength = Number.parseInt(declaredLength, 10);

    if (!Number.isFinite(parsedLength) || parsedLength < 0) {
      return null;
    }

    if (parsedLength > limit) {
      return null;
    }
  }

  if (request.body === null) {
    return new ArrayBuffer(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const chunk = await reader.read();

    if (chunk.done) {
      break;
    }

    totalBytes += chunk.value.byteLength;

    if (totalBytes > limit) {
      await reader.cancel();
      return null;
    }

    chunks.push(chunk.value);
  }

  const payload = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    payload.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return payload.buffer;
}

function parseJson(body: ArrayBuffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function getWebhookMetadata(payload: Record<string, unknown>): Record<string, string | number | null> {
  const repository = isRecord(payload.repository) ? payload.repository : null;
  const installation = isRecord(payload.installation) ? payload.installation : null;

  return {
    action: typeof payload.action === "string" ? payload.action : null,
    installationId: typeof installation?.id === "number" ? installation.id : null,
    repository: typeof repository?.full_name === "string" ? repository.full_name : null
  };
}

function isSupportedEvent(event: string): boolean {
  return (SUPPORTED_EVENTS as readonly string[]).includes(event);
}

function isCiEvent(value: string): value is (typeof CI_EVENTS)[number] {
  return (CI_EVENTS as readonly string[]).includes(value);
}

function getCiHeadSha(
  event: (typeof CI_EVENTS)[number],
  payload: Record<string, unknown>
): string | null {
  if (event === "status") {
    return stringValue(payload.sha);
  }

  const eventPayload = isRecord(payload[event]) ? payload[event] : null;
  return stringValue(eventPayload?.head_sha);
}

function isReviewablePullRequestAction(
  value: unknown
): value is (typeof REVIEWABLE_PULL_REQUEST_ACTIONS)[number] {
  return (
    typeof value === "string" &&
    (REVIEWABLE_PULL_REQUEST_ACTIONS as readonly string[]).includes(value)
  );
}

function isTerminalReviewStatus(status: string): boolean {
  return ["awaiting_ci", "needs_changes", "needs_maintainer_decision", "out_of_scope"].includes(
    status
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  headers: Record<string, string> = {}
): Response {
  return Response.json(body, {
    status,
    headers: { ...JSON_HEADERS, ...headers }
  });
}
