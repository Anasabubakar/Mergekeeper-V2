import { usesOssPolicy } from "../review/oss-policy.ts";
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
import { listAiProviders } from "../db/ai-provider.ts";
import { determineAssignmentStatus } from "../review/assignment-status.ts";
import {
  fingerprintNotification,
  formatTelegramNewPr,
  formatTelegramOutOfScope,
  formatTelegramReviewOutcome
} from "../messages/templates.ts";
import {
  AiProviderError,
  type PullRequestReviewResult
} from "../review/llm-review.ts";
import { reviewPullRequestWithFallback } from "../review/ai-fallback.ts";
import { detectMalwareInPullRequestDiff, formatMalwareReviewComment } from "../review/malware-detection.ts";
import { isAuthorizedReviewTrigger, parseReviewTriggerComment } from "./comment-trigger.ts";
import { approveGitHubWorkflowRun } from "./workflow-run-client.ts";
import { evaluateMergeDecision, type MergeDecisionOutcome } from "../review/merge-decision.ts";
import { kickPendingMergeIntents, recordMergeIntent } from "../review/merge-intent.ts";
import { resumeMergeIntent } from "../review/merge-intent-resume.ts";
import { sendTelegramMessage } from "../telegram/bot-api.ts";
import { sendPullRequestNotification } from "../telegram/pr-notify.ts";
import { createGitHubInstallationToken, GitHubApiError } from "./app-auth.ts";
import { isDependencyBotHandle } from "./dependency-bot.ts";
import { getGitHubIssue, type GitHubIssue } from "./issue-client.ts";
import { extractClosingIssues, extractLinkedIssueNumbers } from "./linked-issues.ts";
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
      | "GITHUB_APP_SLUG"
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

  if (handled && event === "issue_comment" && payload.action === "created") {
    const processing = handleIssueCommentEvent(
      payload,
      env,
      delivery,
      dependencies.githubFetcher,
      dependencies.aiFetcher,
      dependencies.telegramFetcher
    ).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          log: "github_issue_comment_processing_failed",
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

  if (handled && event === "workflow_run") {
    const processing = handleWorkflowRunApprovalEvent(
      payload,
      env,
      delivery,
      dependencies.githubFetcher,
      dependencies.telegramFetcher
    ).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          log: "github_workflow_run_approval_processing_failed",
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

/**
 * Approves a workflow run GitHub is holding for manual approval.
 *
 * GitHub parks a first-time contributor's workflow run until a maintainer approves it, so
 * CI never starts and the merge decision sits at ci_missing indefinitely - the maintainer
 * has to notice and click approve before MergeKeeper can do anything.
 *
 * Note this deliberately removes the gate GitHub puts there: fork code runs in CI, with
 * access to whatever the workflow can reach, before a human has looked at the PR.
 */
async function handleWorkflowRunApprovalEvent(
  payload: Record<string, unknown>,
  env: GitHubWebhookEnv,
  delivery: string,
  githubFetcher?: typeof fetch,
  telegramFetcher?: typeof fetch
): Promise<void> {
  if (
    env.DB === undefined ||
    env.GITHUB_APP_ID === undefined ||
    env.GITHUB_APP_PRIVATE_KEY === undefined
  ) {
    return;
  }

  const workflowRun = isRecord(payload.workflow_run) ? payload.workflow_run : null;

  // "action_required" is GitHub's signal for "waiting for a maintainer to approve", which
  // is distinct from the pass/fail/pending states the CI handler reads.
  if (workflowRun === null || stringValue(workflowRun.status) !== "action_required") {
    return;
  }

  const repository = isRecord(payload.repository) ? payload.repository : null;
  const installation = isRecord(payload.installation) ? payload.installation : null;
  if (isRecord(repository?.owner) && usesOssPolicy(stringValue(repository.owner.login) ?? "")) return;
  const runId = numberValue(workflowRun.id);
  const repositoryId = numberValue(repository?.id);
  const installationId = numberValue(installation?.id);
  const owner = stringValue(isRecord(repository?.owner) ? repository.owner.login : null);
  const name = stringValue(repository?.name);
  const fullName = stringValue(repository?.full_name);

  if (runId === null || repositoryId === null || installationId === null || owner === null || name === null || fullName === null) {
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

  if (repositoryRow === null || repositoryRow.active !== 1) {
    return;
  }

  const deliveryKey = "github:delivery:workflow-approve:" + delivery;
  if (env.KV !== undefined && (await env.KV.get(deliveryKey)) !== null) {
    return;
  }

  if (env.KV !== undefined) {
    await env.KV.put(deliveryKey, "processing", { expirationTtl: 7 * 24 * 60 * 60 });
  }

  try {
    const installationToken = await createGitHubInstallationToken({
      appId: env.GITHUB_APP_ID,
      installationId,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
      fetcher: githubFetcher
    });

    await approveGitHubWorkflowRun({
      owner,
      repository: name,
      runId,
      token: installationToken.token,
      fetcher: githubFetcher
    });

    console.log(JSON.stringify({ log: "workflow_run_auto_approved", repository: fullName, runId }));

    if (env.TELEGRAM_BOT_TOKEN !== undefined) {
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: installationOwner.telegramUserId,
        text: "▶️ Approved a waiting workflow run — " + fullName + "\nCI can now run for a first-time contributor's PR.",
        fetcher: telegramFetcher
      }).catch(() => undefined);
    }

    await completeDelivery(env.KV, deliveryKey);
  } catch (error) {
    const status = error instanceof GitHubApiError ? error.status : null;
    console.error(
      JSON.stringify({
        log: "workflow_run_approval_failed",
        delivery,
        repository: fullName,
        runId,
        status,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );

    // A 403/404 here means the App cannot approve runs yet. Silently logging would leave
    // the maintainer waiting on a PR that never starts CI and no reason why, so tell them
    // what to grant - and how to unblock this PR in the meantime.
    if ((status === 403 || status === 404) && env.TELEGRAM_BOT_TOKEN !== undefined) {
      await notifyWorkflowApprovalSetup({
        env,
        installationId,
        telegramUserId: installationOwner.telegramUserId,
        fullName,
        pullRequestNumber: firstWorkflowRunPullRequestNumber(workflowRun),
        telegramFetcher
      });
    }
  }
}

/**
 * Tells the maintainer how to grant workflow-approval access, once per installation per
 * day. Accepting the permission is an installation-level action, so repeating it for every
 * repository or every stalled PR would be noise about a single fix.
 */
async function notifyWorkflowApprovalSetup({
  env,
  installationId,
  telegramUserId,
  fullName,
  pullRequestNumber,
  telegramFetcher
}: {
  env: GitHubWebhookEnv;
  installationId: number;
  telegramUserId: number;
  fullName: string;
  pullRequestNumber: number | null;
  telegramFetcher?: typeof fetch;
}): Promise<void> {
  if (env.TELEGRAM_BOT_TOKEN === undefined) {
    return;
  }

  const noticeKey = "github:workflow-approval-setup:" + installationId;

  if (env.KV !== undefined) {
    if ((await env.KV.get(noticeKey)) !== null) {
      return;
    }
    await env.KV.put(noticeKey, "sent", { expirationTtl: 24 * 60 * 60 });
  }

  const target = fullName + (pullRequestNumber === null ? "" : " #" + pullRequestNumber);
  const appSlug = env.GITHUB_APP_SLUG ?? "mergekeeper";

  await sendTelegramMessage({
    token: env.TELEGRAM_BOT_TOKEN,
    chatId: telegramUserId,
    text: [
      "⏸️ Workflow waiting for approval — " + target,
      "",
      "GitHub is holding this contributor's workflow run until someone approves it, and I am not allowed to approve it yet. CI cannot start, so I cannot review or merge.",
      "",
      "To let me approve these automatically:",
      "1. Open https://github.com/settings/apps/" + appSlug + "/permissions",
      "2. Under Repository permissions, set Actions to Read and write",
      "3. Save, then open https://github.com/settings/installations and accept the updated permission for this account",
      "",
      "Until then, approve it yourself: open the repository's Actions tab and press Approve and run on the waiting workflow.",
      "",
      "Note: approving lets a first-time contributor's code run in CI before you have read it."
    ].join("\n"),
    fetcher: telegramFetcher
  }).catch(() => undefined);
}

/** workflow_run carries its PRs, but the list is empty for runs from a fork. */
function firstWorkflowRunPullRequestNumber(workflowRun: Record<string, unknown>): number | null {
  if (!Array.isArray(workflowRun.pull_requests)) {
    return null;
  }

  for (const entry of workflowRun.pull_requests) {
    const number = numberValue(isRecord(entry) ? entry.number : null);
    if (number !== null) {
      return number;
    }
  }

  return null;
}

/**
 * Runs a review when someone asks for one with "@mergekeeper review" on a PR.
 *
 * Webhooks are the normal path, but a delivery can be dropped or arrive while the worker
 * is down, and until now nobody outside Telegram could ask for the review again - the
 * contributor just waited. This gives them the same recovery the maintainer already had.
 */
async function handleIssueCommentEvent(
  payload: Record<string, unknown>,
  env: GitHubWebhookEnv,
  delivery: string,
  githubFetcher?: typeof fetch,
  aiFetcher?: typeof fetch,
  telegramFetcher?: typeof fetch
): Promise<void> {
  if (
    env.DB === undefined ||
    env.GITHUB_APP_ID === undefined ||
    env.GITHUB_APP_PRIVATE_KEY === undefined
  ) {
    return;
  }

  const issue = isRecord(payload.issue) ? payload.issue : null;
  const comment = isRecord(payload.comment) ? payload.comment : null;
  const repository = isRecord(payload.repository) ? payload.repository : null;
  const installation = isRecord(payload.installation) ? payload.installation : null;

  // issue_comment fires for plain issues too; only a PR carries this marker.
  if (issue === null || !isRecord(issue.pull_request)) {
    return;
  }

  const body = stringValue(comment?.body);
  const commentAuthor = stringValue(isRecord(comment?.user) ? comment.user.login : null);
  const pullRequestNumber = numberValue(issue.number);
  const repositoryId = numberValue(repository?.id);
  const installationId = numberValue(installation?.id);
  const owner = stringValue(isRecord(repository?.owner) ? repository.owner.login : null);
  const name = stringValue(repository?.name);
  const fullName = stringValue(repository?.full_name);

  if (
    body === null || commentAuthor === null || pullRequestNumber === null ||
    repositoryId === null || installationId === null || owner === null ||
    name === null || fullName === null
  ) {
    return;
  }

  if (!parseReviewTriggerComment(body, env.GITHUB_APP_SLUG ?? "mergekeeper")) {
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

  if (repositoryRow === null || repositoryRow.active !== 1) {
    return;
  }

  const deliveryKey = "github:delivery:comment-trigger:" + delivery;
  if (env.KV !== undefined && (await env.KV.get(deliveryKey)) !== null) {
    return;
  }

  if (env.KV !== undefined) {
    await env.KV.put(deliveryKey, "processing", { expirationTtl: 7 * 24 * 60 * 60 });
  }

  try {
    const installationToken = await createGitHubInstallationToken({
      appId: env.GITHUB_APP_ID,
      installationId,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
      fetcher: githubFetcher
    });
    const pullRequest = await getGitHubPullRequestReviewContext({
      owner,
      repository: name,
      pullRequestNumber,
      token: installationToken.token,
      fetcher: githubFetcher
    });

    const authorized = await isAuthorizedReviewTrigger({
      owner,
      repository: name,
      commentAuthorLogin: commentAuthor,
      pullRequestAuthorLogin: pullRequest.userLogin,
      token: installationToken.token,
      fetcher: githubFetcher
    });

    if (!authorized) {
      console.log(JSON.stringify({ log: "github_review_trigger_denied", repository: fullName, pullRequestNumber, commentAuthor }));
      await upsertGitHubIssueComment({
        owner,
        repository: name,
        issueNumber: pullRequestNumber,
        token: installationToken.token,
        marker: "<!-- mergekeeper:trigger-denied -->",
        legacyPrefixes: [],
        body:
          "<!-- mergekeeper:trigger-denied -->\n**MergeKeeper**\n\n" +
          "Only the author of this pull request or someone with write access to the repository can ask me for a review.",
        fetcher: githubFetcher
      }).catch((error: unknown) => {
        logReviewActionFailure(fullName, pullRequestNumber, "trigger_denied_comment", error);
      });
      await completeDelivery(env.KV, deliveryKey);
      return;
    }

    console.log(JSON.stringify({ log: "github_review_trigger_accepted", repository: fullName, pullRequestNumber, commentAuthor }));
    await reviewPullRequestOnDemand({
      env,
      repository: {
        owner,
        name,
        fullName,
        repositoryId,
        installationId
      },
      pullRequestNumber,
      delivery: "comment-trigger:" + delivery,
      githubFetcher,
      aiFetcher,
      telegramFetcher
    });
    await completeDelivery(env.KV, deliveryKey);
  } catch (error) {
    console.error(
      JSON.stringify({
        log: "github_review_trigger_failed",
        delivery,
        repository: fullName,
        pullRequestNumber,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );
  }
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

  const advisory = usesOssPolicy(owner);
  const linkedIssueNumbers = advisory
    ? extractClosingIssues(pullRequestBody, fullName)
    : extractLinkedIssueNumbers(pullRequestBody, fullName);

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

    if (linkedIssueNumbers.length === 0 || (advisory && linkedIssueNumbers.length > 10)) {
      const issueHint = linkedIssueNumbers.length > 10
        ? "Split this PR into smaller changes. MergeKeeper reviews up to 10 closing references per PR."
        : "Add a closing reference such as `Closes #123` in the PR description for each open issue in this repository.";
      await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
        pullRequestId,
        prNumber: pullRequestNumber,
        openerHandle,
        openerGitHubId,
        status: "missing_linked_issue",
        scopeCheckResult: "needs_maintainer_decision",
        reviewSummary: advisory ? issueHint : "No linked issue was found in the pull request description.",
        // Persisted so CI events can find this row by SHA; leaving it NULL is why these
        // PRs used to be unreachable from the CI webhook entirely.
        lastReviewedHeadSha: headSha,
        lastDeliveryId: delivery
      });

      if (advisory && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY) {
        try {
          const auth = await createGitHubInstallationToken({
            appId: env.GITHUB_APP_ID, installationId, privateKey: env.GITHUB_APP_PRIVATE_KEY, fetcher: githubFetcher
          });
          await upsertGitHubIssueComment({
            owner, repository: name, issueNumber: pullRequestNumber, token: auth.token,
            marker: "<!-- mergekeeper:issue-check -->", body: "<!-- mergekeeper:issue-check -->\n" + issueHint,
            fetcher: githubFetcher
          });
        } catch (error) {
          logReviewActionFailure(fullName, pullRequestNumber, "issue_guidance", error);
        }
      }
      const dependencyBot = isDependencyBotHandle(openerHandle);

      // Standing per-repo policy: dependency bumps never link an issue, so asking every
      // time is pure noise once the maintainer has opted this repository in.
      if (!advisory && dependencyBot && repositoryRow.dependency_bot_auto === 1) {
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

      const escalation = advisory
        ? fullName + " #" + pullRequestNumber + " · " + issueHint
        : "\u26a0\ufe0f Missing issue \u2014 " +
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
        await sendPullRequestNotification({
          database: env.DB,
          token: env.TELEGRAM_BOT_TOKEN,
          maintainerTelegramUserId: installationOwner.telegramUserId,
          repoId: repositoryRow.id,
          pullRequestNumber,
          text: escalation,
          telegramFetcher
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

    if (advisory && (failedNumbers.length > 0 || resolvedIssues.some((issue) => issue.state !== "open"))) {
      const invalid = [...failedNumbers, ...resolvedIssues.filter((issue) => issue.state !== "open").map((issue) => issue.number)];
      const summary = "Could not verify open issues " + invalid.map((n) => "#" + n).join(", ") +
        ". Check the closing references and retry the review.";
      await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
        pullRequestId, prNumber: pullRequestNumber, openerHandle, openerGitHubId,
        status: "linked_issue_unresolved", scopeCheckResult: "needs_maintainer_decision",
        reviewSummary: summary, lastDeliveryId: delivery
      });
      await upsertGitHubIssueComment({
        owner, repository: name, issueNumber: pullRequestNumber, token: installationToken.token,
        marker: "<!-- mergekeeper:issue-check -->", body: "<!-- mergekeeper:issue-check -->\n" + summary,
        fetcher: githubFetcher
      });
      await completeDelivery(env.KV, deliveryKey);
      return;
    }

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
        await sendPullRequestNotification({
          database: env.DB,
          token: env.TELEGRAM_BOT_TOKEN,
          maintainerTelegramUserId: installationOwner.telegramUserId,
          repoId: repositoryRow.id,
          pullRequestNumber,
          text:
            "\u26a0\ufe0f Needs review \u2014 " +
            fullName +
            " #" +
            pullRequestNumber +
            "\n" +
            summary,
          telegramFetcher
        });
        await completeDelivery(env.KV, deliveryKey);
        return;
      }

      const malwareScan = detectMalwareInPullRequestDiff(diff.text);
      if (malwareScan.findings.length > 0) {
        await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
          pullRequestId,
          prNumber: pullRequestNumber,
          linkedIssueId: issue.id,
          linkedIssueNumber: issue.number,
          openerHandle,
          openerGitHubId,
          status: "needs_maintainer_decision",
          scopeCheckResult: "malware_suspected",
          reviewSummary: malwareScan.summary,
          assignmentStatus,
          lastReviewedHeadSha: headSha,
          lastDeliveryId: delivery
        });

        const comment = formatMalwareReviewComment(malwareScan, headSha);
        try {
          await upsertGitHubIssueComment({
            owner,
            repository: name,
            issueNumber: pullRequestNumber,
            token: installationToken.token,
            marker: "<!-- mergekeeper:malware-detection -->",
            body: comment,
            fetcher: githubFetcher
          });
        } catch (error) {
          logReviewActionFailure(fullName, pullRequestNumber, "malware_detection_comment", error);
        }

        await sendPullRequestNotification({
          database: env.DB,
          token: env.TELEGRAM_BOT_TOKEN,
          maintainerTelegramUserId: installationOwner.telegramUserId,
          repoId: repositoryRow.id,
          pullRequestNumber,
          text: [
            "\ud83d\udea8 Malware suspected \u2014 " + fullName + " #" + pullRequestNumber,
            malwareScan.summary,
            ...malwareScan.findings.slice(0, 5).map((finding) => "\u2022 " + finding.rule + " in " + finding.path),
            "MergeKeeper blocked review and merge. Do not run this branch until it is investigated."
          ].join("\n"),
          telegramFetcher
        });
        await completeDelivery(env.KV, deliveryKey);
        return;
      }

      // Malware detection is deterministic and provider-independent, so it runs before
      // pausing for missing AI configuration. A connected repository remains protected
      // even when the maintainer has not configured an LLM yet.
      if (env.AI_CONFIG_ENCRYPTION_KEY === undefined) {
        throw new Error("AI provider credential decryption is unavailable");
      }

      const providers = await listAiProviders(
        env.DB,
        installationOwner.maintainerId,
        env.AI_CONFIG_ENCRYPTION_KEY
      );

      if (providers.length === 0) {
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
        await sendPullRequestNotification({
          database: env.DB,
          token: env.TELEGRAM_BOT_TOKEN,
          maintainerTelegramUserId: installationOwner.telegramUserId,
          repoId: repositoryRow.id,
          pullRequestNumber,
          text:
            "\u26a0\ufe0f Review paused \u2014 " +
            fullName +
            " #" +
            pullRequestNumber +
            "\nAI provider is not configured. Use /ai to connect one.",
          telegramFetcher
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
      const { review } = await reviewPullRequestWithFallback({
        providers,
        input: {
          repository: fullName,
          reviewStrictness: advisory ? "strict" : repositoryRow.review_strictness ?? "standard",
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
            database: env.DB,
            repositoryId: repositoryRow.id,
            token: env.TELEGRAM_BOT_TOKEN,
            chatId: installationOwner.telegramUserId,
            repository: fullName,
            pullRequestNumber,
            issueNumber: issue.number,
            reviewSummary: reviewedEvent.review_summary ?? review.summary,
            ciStatus: decision === "reviewed" ? "passing" : decision === "ci_failing" ? "failing" : decision === "ci_pending" ? "pending" : decision === "ci_missing" ? "missing" : reviewedEvent.ci_status,
            action: formatReviewDecisionAction(decision),
            fetcher: telegramFetcher
          });
        }
      } else if (reviewedEvent.status === "needs_changes") {
        await sendTelegramReviewOutcome({
          database: env.DB,
          repositoryId: repositoryRow.id,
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
      // Never swallow the reason: a vague "review failed" with no detail leaves the
      // maintainer unable to tell a one-off hiccup from a PR that will fail identically on
      // every retry (e.g. a diff too large for GitHub to return at all).
      const failureReason = providerError !== null
        ? providerError.message
        : error instanceof Error && error.message.trim().length > 0
          ? error.message.slice(0, 500)
          : "Automated review failed and requires another event or manual retry.";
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
        reviewSummary: `Automated review failed: ${failureReason}`,
        assignmentStatus,
        lastDeliveryId: delivery
      });
      await sendPullRequestNotification({
        database: env.DB,
        token: env.TELEGRAM_BOT_TOKEN,
        maintainerTelegramUserId: installationOwner.telegramUserId,
        repoId: repositoryRow.id,
        pullRequestNumber,
        text:
          "\u26a0\ufe0f Review unavailable \u2014 " +
          fullName +
          " #" +
          pullRequestNumber +
          "\n" + failureReason + " No approval or merge action was taken.",
        telegramFetcher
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
      await sendPullRequestNotification({
        database,
        token: telegramToken,
        maintainerTelegramUserId: telegramUserId,
        repoId: repositoryId,
        pullRequestNumber,
        text: formatTelegramOutOfScope({
          repository,
          pullRequestNumber,
          issueNumber
        }),
        telegramFetcher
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

    if (usesOssPolicy(owner)) return event;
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
  database,
  repositoryId,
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
  database: D1Database;
  repositoryId: number;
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
  await sendPullRequestNotification({
    database,
    token,
    maintainerTelegramUserId: chatId,
    repoId: repositoryId,
    pullRequestNumber,
    text: formatTelegramReviewOutcome({
      repository,
      pullRequestNumber,
      issueNumber,
      scopeStatus: "in_scope",
      reviewSummary,
      ciStatus: ciStatus === "failing" || ciStatus === "pending" || ciStatus === "missing" || ciStatus === "passing" ? ciStatus : "not_checked",
      action
    }),
    telegramFetcher: fetcher
  });
}

function formatReviewDecisionAction(decision: MergeDecisionOutcome): string {
  switch (decision) {
    case "ci_failing": return "Waiting for CI to pass before merge.";
    case "ci_pending": return "Waiting for CI to finish before merge.";
    case "ci_missing": return "No CI result was reported; maintainer action is required.";
    case "reviewed": return "Review complete. CI passed. A maintainer decides on GitHub.";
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

/**
 * Renders findings the way a contributor can act on them: where the problem is, what is
 * wrong, what to change, and a prompt they can hand straight to their own coding agent.
 * Blocking findings come first so merge-critical work is not buried under nitpicks.
 */
function formatNeedsChangesReview(review: PullRequestReviewResult, headSha: string): string {
  const lines = ["**Needs changes**", "", review.summary];

  const blocking = review.findings.filter((finding) => finding.severity !== "suggestion");
  const suggestions = review.findings.filter((finding) => finding.severity === "suggestion");

  if (blocking.length > 0) {
    lines.push("", "---", "", "## Blocking");
    for (const finding of blocking) lines.push(...formatReviewFinding(finding));
  }

  if (suggestions.length > 0) {
    lines.push("", "---", "", "## Suggestions");
    for (const finding of suggestions) lines.push(...formatReviewFinding(finding));
  }

  lines.push("", "---", "", "Reviewed commit: `" + headSha + "`.");

  return lines.join("\n");
}

function formatReviewFinding(finding: PullRequestReviewResult["findings"][number]): string[] {
  const location =
    finding.path === null
      ? "General"
      : "`" + finding.path + (finding.line === null ? "" : ":" + finding.line) + "`";
  const lines = ["", "### " + location, "", "**Problem:** " + finding.message];

  if (finding.suggestedFix !== null) {
    lines.push("", "**Suggested fix:** " + finding.suggestedFix);
  }

  if (finding.agentPrompt !== null) {
    lines.push(
      "",
      "<details>",
      "<summary>Prompt for an AI coding agent</summary>",
      "",
      "```",
      // A prompt containing its own fence would otherwise break out of this block.
      finding.agentPrompt.replace(/```/g, "'''"),
      "```",
      "",
      "</details>"
    );
  }

  return lines;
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
  return ["reviewed", "awaiting_ci", "needs_changes", "needs_maintainer_decision", "out_of_scope"].includes(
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
