import { verifyGitHubWebhookSignature } from "./webhook-signature.ts";
import { findActiveInstallationOwner } from "../db/onboarding.ts";
import {
  findIssueAssignment,
  upsertPullRequestEvent,
  upsertRepository
} from "../db/operations.ts";
import { determineAssignmentStatus } from "../review/assignment-status.ts";
import { sendTelegramMessage } from "../telegram/bot-api.ts";
import { createGitHubInstallationToken } from "./app-auth.ts";
import { getGitHubIssue } from "./issue-client.ts";
import { extractLinkedIssueNumbers } from "./linked-issues.ts";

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

type GitHubWebhookEnv = Pick<Env, "GITHUB_WEBHOOK_SECRET"> &
  Partial<
    Pick<
      Env,
      | "DB"
      | "GITHUB_APP_ID"
      | "GITHUB_APP_PRIVATE_KEY"
      | "KV"
      | "TELEGRAM_BOT_TOKEN"
    >
  >;

export interface GitHubWebhookDependencies {
  githubFetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
  waitUntil?: (promise: Promise<void>) => void;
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

  return jsonResponse({ accepted: true, delivery, event, handled }, 202);
}

async function handlePullRequestEvent(
  payload: Record<string, unknown>,
  env: GitHubWebhookEnv,
  delivery: string,
  githubFetcher?: typeof fetch,
  telegramFetcher?: typeof fetch
): Promise<void> {
  if (payload.action !== "opened" || env.DB === undefined || env.TELEGRAM_BOT_TOKEN === undefined) {
    return;
  }

  const pullRequest = isRecord(payload.pull_request) ? payload.pull_request : null;
  const repository = isRecord(payload.repository) ? payload.repository : null;
  const installation = isRecord(payload.installation) ? payload.installation : null;
  const repositoryOwner = isRecord(repository?.owner) ? repository.owner : null;
  const user = isRecord(pullRequest?.user) ? pullRequest.user : null;
  const repositoryId = numberValue(repository?.id);
  const installationId = numberValue(installation?.id);
  const pullRequestId = numberValue(pullRequest?.id);
  const pullRequestNumber = numberValue(pullRequest?.number);
  const fullName = stringValue(repository?.full_name);
  const owner = stringValue(repositoryOwner?.login);
  const name = stringValue(repository?.name);
  const openerHandle = stringValue(user?.login);
  const openerGitHubId = numberValue(user?.id);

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
    typeof pullRequest?.body === "string" ? pullRequest.body : null,
    fullName
  );

  if (linkedIssueNumbers.length === 0) {
    return;
  }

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

    if (linkedIssueNumbers.length > 1) {
      await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
        pullRequestId,
        prNumber: pullRequestNumber,
        openerHandle,
        openerGitHubId,
        status: "multiple_linked_issues",
        scopeCheckResult: "needs_maintainer_decision",
        reviewSummary: "Multiple linked issues require maintainer direction before review.",
        lastDeliveryId: delivery
      });

      const issueList = linkedIssueNumbers.map((issueNumber) => "#" + issueNumber).join(", ");
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: installationOwner.telegramUserId,
        text:
          "⚠️ Multiple issues — " +
          fullName +
          " #" +
          pullRequestNumber +
          "\nLinked issues: " +
          issueList +
          "\nOpened by: " +
          openerHandle +
          "\nYour call — reply with the issue number to review against.",
        fetcher: telegramFetcher
      });

      await completeDelivery(env.KV, deliveryKey);
      return;
    }

    if (env.GITHUB_APP_ID === undefined || env.GITHUB_APP_PRIVATE_KEY === undefined) {
      throw new Error("GitHub App authentication is unavailable");
    }

    const issueNumber = linkedIssueNumbers[0];
    const installationToken = await createGitHubInstallationToken({
      appId: env.GITHUB_APP_ID,
      installationId,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
      fetcher: githubFetcher
    });
    const issue = await getGitHubIssue({
      owner,
      repository: name,
      issueNumber,
      token: installationToken.token,
      fetcher: githubFetcher
    });

    if (issue === null) {
      await upsertPullRequestEvent(env.DB, installationOwner.maintainerId, repositoryRow.id, {
        pullRequestId,
        prNumber: pullRequestNumber,
        linkedIssueNumber: issueNumber,
        openerHandle,
        openerGitHubId,
        status: "linked_issue_unresolved",
        scopeCheckResult: "reference_is_pull_request",
        reviewSummary: "The linked number resolves to a pull request, not an issue.",
        lastDeliveryId: delivery
      });
      await completeDelivery(env.KV, deliveryKey);
      return;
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

    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: installationOwner.telegramUserId,
      text:
        " New PR \u2014 " +
        fullName +
        "\nIssue: #" +
        issue.number +
        " \u2014 " +
        issue.title +
        "\nOpened by: " +
        openerHandle,
      fetcher: telegramFetcher
    });
    await completeDelivery(env.KV, deliveryKey);
  } catch (error) {
    if (env.KV !== undefined) {
      await env.KV.delete(deliveryKey);
    }

    throw error;
  }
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
