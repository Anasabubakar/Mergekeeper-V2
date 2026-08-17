import {
  clearAiProviderConfig,
  clearAiProviderSetup,
  configureAiProvider,
  createAiProviderSetup,
  findActiveAiProviderSetup,
  getAiProviderStatus
} from "../db/ai-provider.ts";
import { clearTelegramInputSession } from "../db/telegram-input.ts";
import { deleteTelegramMessage, sendTelegramMessage } from "./bot-api.ts";

export const AGENTROUTER_REFERRAL_URL = "https://agentrouter.org/register?aff=LSWT";

const AGENTROUTER_BASE_URL = "https://agentrouter.org/v1";
const AGENTROUTER_RECOMMENDED_MODEL = "gpt-5.6-sol";

type AiProviderTelegramEnv = Pick<
  Env,
  "AI_CONFIG_ENCRYPTION_KEY" | "DB" | "TELEGRAM_BOT_TOKEN"
>;

export interface AiProviderTelegramInput {
  command: { name: string; argument: string | null } | null;
  text: string | null;
  messageId: number | null;
  maintainerId: number;
  chatId: number;
  now: Date;
}

export type AiProviderTelegramResult =
  | "ai_status"
  | "ai_help"
  | "ai_setup_started"
  | "ai_setup_cancelled"
  | "ai_config_cleared"
  | "ai_configured"
  | "ai_configured_key_retained"
  | "ai_key_rejected";

export async function handleAiProviderTelegramInput(
  input: AiProviderTelegramInput,
  env: AiProviderTelegramEnv,
  fetcher?: typeof fetch
): Promise<AiProviderTelegramResult | null> {
  if (input.command?.name === "ai") {
    return handleAiCommand(input, env, fetcher);
  }

  if (input.command !== null || input.text === null || input.messageId === null) {
    return null;
  }

  const setup = await findActiveAiProviderSetup(env.DB, input.maintainerId, input.now);

  if (setup === null) {
    return null;
  }

  if (setup.stage !== "api_key") {
    return null;
  }

  let configured;
  try {
    configured = await configureAiProvider(env.DB, input.maintainerId, {
      baseUrl: setup.baseUrl,
      model: setup.model,
      apiKey: input.text,
      encryptionKey: env.AI_CONFIG_ENCRYPTION_KEY
    });
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }

    await tryDeleteCredentialMessage(input, env, fetcher);
    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text: "API key rejected. Send a single-line provider token, or use /ai cancel.",
      fetcher
    });
    return "ai_key_rejected";
  }

  if (configured === null) {
    throw new Error("Maintainer was not available while configuring the AI provider");
  }

  const credentialMessageDeleted = await tryDeleteCredentialMessage(input, env, fetcher);
  await clearAiProviderSetup(env.DB, input.maintainerId);

  await sendTelegramMessage({
    token: env.TELEGRAM_BOT_TOKEN,
    chatId: input.chatId,
    text: credentialMessageDeleted
      ? `AI provider configured.\nBase URL: ${configured.baseUrl}\nModel: ${configured.model}`
      : `AI provider configured.\nBase URL: ${configured.baseUrl}\nModel: ${configured.model}\nTelegram could not delete the API key message. Delete it manually from this chat.`,
    fetcher
  });

  return credentialMessageDeleted ? "ai_configured" : "ai_configured_key_retained";
}

async function handleAiCommand(
  input: AiProviderTelegramInput,
  env: AiProviderTelegramEnv,
  fetcher?: typeof fetch
): Promise<AiProviderTelegramResult> {
  const argument = input.command?.argument?.trim() ?? "";
  const action = argument.toLowerCase();

  if (argument.length === 0 || action === "status") {
    const status = await getAiProviderStatus(env.DB, input.maintainerId);
    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text: formatAiStatus(status),
      fetcher
    });
    return "ai_status";
  }

  if (action === "agentrouter") {
    return startAiSetup(
      input,
      env,
      { baseUrl: AGENTROUTER_BASE_URL, model: AGENTROUTER_RECOMMENDED_MODEL },
      fetcher
    );
  }

  if (action === "cancel") {
    await clearAiProviderSetup(env.DB, input.maintainerId);
    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text: "AI provider setup cancelled.",
      fetcher
    });
    return "ai_setup_cancelled";
  }

  if (action === "clear") {
    await clearAiProviderConfig(env.DB, input.maintainerId);
    await clearAiProviderSetup(env.DB, input.maintainerId);
    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text: "AI provider configuration cleared.",
      fetcher
    });
    return "ai_config_cleared";
  }

  const customProvider = /^set\s+(\S+)\s+(\S+)$/i.exec(argument);

  if (customProvider !== null) {
    try {
      return await startAiSetup(
        input,
        env,
        { baseUrl: customProvider[1], model: customProvider[2] },
        fetcher
      );
    } catch (error) {
      if (!(error instanceof TypeError)) {
        throw error;
      }
    }
  }

  await sendTelegramMessage({
    token: env.TELEGRAM_BOT_TOKEN,
    chatId: input.chatId,
    text: aiHelpText(),
    fetcher
  });
  return "ai_help";
}

async function startAiSetup(
  input: AiProviderTelegramInput,
  env: AiProviderTelegramEnv,
  provider: { baseUrl: string; model: string },
  fetcher?: typeof fetch
): Promise<"ai_setup_started"> {
  await clearTelegramInputSession(env.DB, input.maintainerId);
  const setup = await createAiProviderSetup(env.DB, input.maintainerId, provider, input.now);

  await sendTelegramMessage({
    token: env.TELEGRAM_BOT_TOKEN,
    chatId: input.chatId,
    text: `AI provider setup - awaiting API key\nBase URL: ${setup.baseUrl}\nModel: ${setup.model}\n\nSend only the API key in your next message within 10 minutes. MergeKeeper will encrypt it and delete that message. Use /ai cancel to stop.`,
    fetcher
  });
  return "ai_setup_started";
}

async function tryDeleteCredentialMessage(
  input: AiProviderTelegramInput,
  env: AiProviderTelegramEnv,
  fetcher?: typeof fetch
): Promise<boolean> {
  if (input.messageId === null) {
    return false;
  }

  try {
    await deleteTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      messageId: input.messageId,
      fetcher
    });
    return true;
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "telegram_ai_key_delete_failed",
        chatId: input.chatId,
        messageId: input.messageId,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );
    return false;
  }
}

function formatAiStatus(status: { baseUrl: string; model: string } | null): string {
  if (status === null) {
    return `AI provider - not configured\n\n${aiHelpText()}`;
  }

  return `AI provider - configured\nBase URL: ${status.baseUrl}\nModel: ${status.model}\n\nChange: /ai agentrouter or /ai set <https-base-url> <model>\nClear: /ai clear`;
}

function aiHelpText(): string {
  return `Recommended provider: AgentRouter\nCreate an account: ${AGENTROUTER_REFERRAL_URL}\nConfigure recommended model: /ai agentrouter\nCustom provider: /ai set <https-base-url> <model>`;
}
