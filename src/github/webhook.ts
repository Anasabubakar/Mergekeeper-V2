import { verifyGitHubWebhookSignature } from "./webhook-signature.ts";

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

type GitHubWebhookEnv = Pick<Env, "GITHUB_WEBHOOK_SECRET">;

export async function handleGitHubWebhook(
  request: Request,
  env: GitHubWebhookEnv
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

  return jsonResponse({ accepted: true, delivery, event, handled }, 202);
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
