import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";

const MAX_TELEGRAM_PAYLOAD_BYTES = 1024 * 1024;
const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
const JSON_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8"
} as const;

type TelegramWebhookEnv = Pick<
  Env,
  "TELEGRAM_MAINTAINER_ID" | "TELEGRAM_WEBHOOK_SECRET"
>;

export async function handleTelegramWebhook(
  request: Request,
  env: TelegramWebhookEnv
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "POST" });
  }

  if (!hasValidSecret(request.headers.get(TELEGRAM_SECRET_HEADER), env.TELEGRAM_WEBHOOK_SECRET)) {
    return jsonResponse({ error: "invalid_secret" }, 401);
  }

  const body = await readRequestBody(request, MAX_TELEGRAM_PAYLOAD_BYTES);

  if (body === null) {
    return jsonResponse({ error: "payload_too_large" }, 413);
  }

  const update = parseJson(body);

  if (update === null) {
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  const metadata = getUpdateMetadata(update);
  const authorized = metadata.senderId === parseTelegramUserId(env.TELEGRAM_MAINTAINER_ID);

  console.log(
    JSON.stringify({
      log: "telegram_webhook_received",
      authorized,
      chatId: metadata.chatId,
      messageType: metadata.messageType,
      senderId: metadata.senderId,
      updateId: metadata.updateId
    })
  );

  if (!authorized) {
    return jsonResponse({ accepted: true, ignored: "unauthorized_sender" }, 200);
  }

  return jsonResponse({ accepted: true, updateId: metadata.updateId }, 202);
}

function hasValidSecret(actual: string | null, expected: string): boolean {
  if (actual === null || expected.length === 0) {
    return false;
  }

  const actualDigest = createHash("sha256").update(actual).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();

  return timingSafeEqual(actualDigest, expectedDigest);
}

function parseTelegramUserId(value: string): number | null {
  if (!/^[1-9][0-9]*$/.test(value)) {
    return null;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function readRequestBody(request: Request, limit: number): Promise<ArrayBuffer | null> {
  const declaredLength = request.headers.get("content-length");

  if (declaredLength !== null) {
    const parsedLength = Number.parseInt(declaredLength, 10);

    if (!Number.isFinite(parsedLength) || parsedLength < 0 || parsedLength > limit) {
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

  const body = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body.buffer;
}

function parseJson(body: ArrayBuffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function getUpdateMetadata(update: Record<string, unknown>): {
  chatId: number | null;
  messageType: string | null;
  senderId: number | null;
  updateId: number | null;
} {
  const message = isRecord(update.message) ? update.message : null;
  const from = isRecord(message?.from) ? message.from : null;
  const chat = isRecord(message?.chat) ? message.chat : null;

  return {
    chatId: typeof chat?.id === "number" && Number.isSafeInteger(chat.id) ? chat.id : null,
    messageType: message === null ? null : typeof message.text === "string" ? "text" : "message",
    senderId: typeof from?.id === "number" && Number.isSafeInteger(from.id) ? from.id : null,
    updateId:
      typeof update.update_id === "number" && Number.isSafeInteger(update.update_id)
        ? update.update_id
        : null
  };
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
