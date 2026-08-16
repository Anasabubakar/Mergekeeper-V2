import assert from "node:assert/strict";
import test from "node:test";

import {
  deleteTelegramMessage,
  getTelegramBot,
  sendTelegramMessage,
  setTelegramWebhook,
  TelegramApiError
} from "../src/telegram/bot-api.ts";

const token = "1234567890:telegram-test-token";

test("validates a bot with getMe", async () => {
  let capturedRequest;
  const fetcher = async (input, init) => {
    capturedRequest = new Request(input, init);
    return Response.json({
      ok: true,
      result: { id: 1234567890, is_bot: true, first_name: "MergeKeeper", username: "mergekeeper_bot" }
    });
  };

  const bot = await getTelegramBot({ token, fetcher });

  assert.deepEqual(bot, {
    id: 1234567890,
    isBot: true,
    firstName: "MergeKeeper",
    username: "mergekeeper_bot"
  });
  assert.equal(capturedRequest.url, `https://api.telegram.org/bot${token}/getMe`);
  assert.equal(capturedRequest.method, "POST");
});

test("configures a webhook with only message updates", async () => {
  let capturedRequest;
  const fetcher = async (input, init) => {
    capturedRequest = new Request(input, init);
    return Response.json({ ok: true, result: true });
  };

  assert.equal(
    await setTelegramWebhook({
      token,
      url: "https://mergekeeper-v2.example.workers.dev/webhooks/telegram",
      secretToken: "webhook-secret",
      fetcher
    }),
    true
  );

  assert.deepEqual(await capturedRequest.json(), {
    allowed_updates: ["message"],
    secret_token: "webhook-secret",
    url: "https://mergekeeper-v2.example.workers.dev/webhooks/telegram"
  });
});

test("sends plain text messages", async () => {
  let capturedRequest;
  const fetcher = async (input, init) => {
    capturedRequest = new Request(input, init);
    return Response.json({ ok: true, result: { message_id: 77 } });
  };

  assert.deepEqual(
    await sendTelegramMessage({ token, chatId: 6276900263, text: "Status", fetcher }),
    { messageId: 77 }
  );
  assert.deepEqual(await capturedRequest.json(), { chat_id: 6276900263, text: "Status" });
});

test("deletes an incoming private-chat message", async () => {
  let capturedRequest;
  const fetcher = async (input, init) => {
    capturedRequest = new Request(input, init);
    return Response.json({ ok: true, result: true });
  };

  assert.equal(
    await deleteTelegramMessage({
      token,
      chatId: 6276900263,
      messageId: 45,
      fetcher
    }),
    true
  );
  assert.equal(capturedRequest.url, `https://api.telegram.org/bot${token}/deleteMessage`);
  assert.deepEqual(await capturedRequest.json(), {
    chat_id: 6276900263,
    message_id: 45
  });
});

test("surfaces Telegram API errors without exposing the token", async () => {
  const fetcher = async () =>
    Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });

  await assert.rejects(
    getTelegramBot({ token, fetcher }),
    (error) => {
      assert.equal(error instanceof TelegramApiError, true);
      assert.equal(error.errorCode, 401);
      assert.match(error.message, /Unauthorized/);
      assert.equal(error.message.includes(token), false);
      return true;
    }
  );
});
