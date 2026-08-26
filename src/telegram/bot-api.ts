const TELEGRAM_API_URL = "https://api.telegram.org";
const TELEGRAM_USER_AGENT = "MergeKeeper/2";
const MAX_TELEGRAM_RESPONSE_BYTES = 256 * 1024;

type TelegramApiInput = {
  token: string;
  method: string;
  body?: Record<string, unknown>;
  fetcher?: typeof fetch;
};

type TelegramApiEnvelope = {
  ok: boolean;
  result?: unknown;
  description?: string;
  error_code?: number;
};

export type TelegramBot = {
  id: number;
  isBot: boolean;
  firstName: string;
  username: string | null;
};

export type TelegramInlineKeyboardButton = { text: string } &
  (
    | { callback_data: string; url?: never }
    | { callback_data?: never; url: string }
  );

export type TelegramReplyMarkup = {
  inline_keyboard: TelegramInlineKeyboardButton[][];
};

export type TelegramBotCommand = {
  command: string;
  description: string;
};

export const MERGEKEEPER_BOT_COMMANDS: TelegramBotCommand[] = [
  { command: "start", description: "Open MergeKeeper" },
  { command: "help", description: "Show all commands" },
  { command: "status", description: "Show connection status" },
  { command: "on", description: "Resume automatic processing" },
  { command: "off", description: "Pause automatic processing" },
  { command: "check", description: "Check open PR status" },
  { command: "stop", description: "Stop the active PR batch" },
  { command: "groups", description: "Manage Telegram group reviews" },
  { command: "repo", description: "Manage repository settings" },
  { command: "ai", description: "Manage AI provider settings" },
  { command: "mcp", description: "Manage MCP servers" },
  { command: "connect", description: "Connect a GitHub installation" },
  { command: "group_reviews", description: "Enable or disable a group" },
  { command: "mergekeeper_on", description: "Enable reviews in this group" },
  { command: "mergekeeper_off", description: "Disable reviews in this group" }
];

export class TelegramApiError extends Error {
  readonly errorCode: number | null;

  constructor(message: string, errorCode: number | null) {
    super(message);
    this.name = "TelegramApiError";
    this.errorCode = errorCode;
  }
}

export async function getTelegramBot({
  token,
  fetcher = fetch
}: Pick<TelegramApiInput, "token" | "fetcher">): Promise<TelegramBot> {
  const result = await callTelegramApi({ token, method: "getMe", fetcher });

  if (
    !isRecord(result) ||
    typeof result.id !== "number" ||
    !Number.isSafeInteger(result.id) ||
    result.is_bot !== true ||
    typeof result.first_name !== "string"
  ) {
    throw new TelegramApiError("Telegram getMe response was malformed", null);
  }

  return {
    id: result.id,
    isBot: result.is_bot,
    firstName: result.first_name,
    username: typeof result.username === "string" ? result.username : null
  };
}

export async function setTelegramWebhook({
  token,
  url,
  secretToken,
  allowedUpdates = ["message", "callback_query", "my_chat_member"],
  fetcher = fetch
}: {
  token: string;
  url: string;
  secretToken: string;
  allowedUpdates?: string[];
  fetcher?: typeof fetch;
}): Promise<true> {
  const result = await callTelegramApi({
    token,
    method: "setWebhook",
    body: {
      allowed_updates: allowedUpdates,
      secret_token: secretToken,
      url
    },
    fetcher
  });

  if (result !== true) {
    throw new TelegramApiError("Telegram setWebhook response was malformed", null);
  }

  return true;
}

export async function sendTelegramMessage({
  token,
  chatId,
  text,
  replyToMessageId,
  replyMarkup,
  fetcher = fetch
}: {
  token: string;
  chatId: number | string;
  text: string;
  replyToMessageId?: number;
  replyMarkup?: TelegramReplyMarkup;
  fetcher?: typeof fetch;
}): Promise<{ messageId: number }> {
  const result = await callTelegramApi({
    token,
    method: "sendMessage",
    body: {
      chat_id: chatId,
      text,
      ...(replyToMessageId === undefined ? {} : { reply_to_message_id: replyToMessageId }),
      ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup })
    },
    fetcher
  });

  if (!isRecord(result) || typeof result.message_id !== "number") {
    throw new TelegramApiError("Telegram sendMessage response was malformed", null);
  }

  return { messageId: result.message_id };
}

export async function sendTelegramTypingAction({
  token,
  chatId,
  fetcher = fetch
}: {
  token: string;
  chatId: number | string;
  fetcher?: typeof fetch;
}): Promise<true> {
  const result = await callTelegramApi({
    token,
    method: "sendChatAction",
    body: {
      chat_id: chatId,
      action: "typing"
    },
    fetcher
  });

  if (result !== true) {
    throw new TelegramApiError("Telegram sendChatAction response was malformed", null);
  }

  return true;
}

export async function editTelegramMessage({
  token,
  chatId,
  messageId,
  text,
  replyMarkup,
  fetcher = fetch
}: {
  token: string;
  chatId: number | string;
  messageId: number;
  text: string;
  replyMarkup?: TelegramReplyMarkup;
  fetcher?: typeof fetch;
}): Promise<{ messageId: number }> {
  const result = await callTelegramApi({
    token,
    method: "editMessageText",
    body: {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup })
    },
    fetcher
  });

  if (!isRecord(result) || typeof result.message_id !== "number") {
    throw new TelegramApiError("Telegram editMessageText response was malformed", null);
  }

  return { messageId: result.message_id };
}

export async function answerTelegramCallbackQuery({
  token,
  callbackQueryId,
  text,
  fetcher = fetch
}: {
  token: string;
  callbackQueryId: string;
  text?: string;
  fetcher?: typeof fetch;
}): Promise<true> {
  const result = await callTelegramApi({
    token,
    method: "answerCallbackQuery",
    body: {
      callback_query_id: callbackQueryId,
      ...(text === undefined ? {} : { text })
    },
    fetcher
  });

  if (result !== true) {
    throw new TelegramApiError("Telegram answerCallbackQuery response was malformed", null);
  }

  return true;
}

export async function setTelegramCommands({
  token,
  commands,
  fetcher = fetch
}: {
  token: string;
  commands: TelegramBotCommand[];
  fetcher?: typeof fetch;
}): Promise<true> {
  const result = await callTelegramApi({
    token,
    method: "setMyCommands",
    body: { commands },
    fetcher
  });

  if (result !== true) {
    throw new TelegramApiError("Telegram setMyCommands response was malformed", null);
  }

  return true;
}

export async function deleteTelegramMessage({
  token,
  chatId,
  messageId,
  fetcher = fetch
}: {
  token: string;
  chatId: number | string;
  messageId: number;
  fetcher?: typeof fetch;
}): Promise<true> {
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    throw new TypeError("Telegram message ID must be a positive integer");
  }

  const result = await callTelegramApi({
    token,
    method: "deleteMessage",
    body: { chat_id: chatId, message_id: messageId },
    fetcher
  });

  if (result !== true) {
    throw new TelegramApiError("Telegram deleteMessage response was malformed", null);
  }

  return true;
}

async function callTelegramApi({
  token,
  method,
  body,
  fetcher = fetch
}: TelegramApiInput): Promise<unknown> {
  if (token.length === 0) {
    throw new TypeError("Telegram bot token is required");
  }

  const response = await fetcher(`${TELEGRAM_API_URL}/bot${token}/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": TELEGRAM_USER_AGENT
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = await readJsonResponse(response);

  if (!response.ok || payload === null || payload.ok !== true) {
    const description = payload?.description;
    const detail = typeof description === "string" ? `: ${description}` : "";
    const errorCode = typeof payload?.error_code === "number" ? payload.error_code : null;
    throw new TelegramApiError(
      `Telegram ${method} request failed with ${response.status}${detail}`,
      errorCode
    );
  }

  return payload.result;
}

async function readJsonResponse(response: Response): Promise<TelegramApiEnvelope | null> {
  const body = await readBoundedBody(response, MAX_TELEGRAM_RESPONSE_BYTES);

  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    return isRecord(parsed) && typeof parsed.ok === "boolean"
      ? (parsed as TelegramApiEnvelope)
      : null;
  } catch {
    return null;
  }
}

async function readBoundedBody(response: Response, limit: number): Promise<ArrayBuffer> {
  const declaredLength = response.headers.get("content-length");

  if (declaredLength !== null) {
    const parsedLength = Number.parseInt(declaredLength, 10);

    if (Number.isFinite(parsedLength) && parsedLength > limit) {
      await response.body?.cancel();
      throw new TelegramApiError("Telegram API response exceeded the size limit", null);
    }
  }

  if (response.body === null) {
    return new ArrayBuffer(0);
  }

  const reader = response.body.getReader();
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
      throw new TelegramApiError("Telegram API response exceeded the size limit", null);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
