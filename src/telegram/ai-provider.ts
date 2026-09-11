import {
  addAiProvider,
  clearAiProviderConfig,
  clearAiProviderSetup,
  configureAiProvider,
  createAiProviderSetup,
  createAiProviderTemplateSetup,
  createCustomAiProviderSetup,
  findActiveAiProviderSetup,
  getAiProviderStatus,
  listAiProviderStatuses,
  removeAiProvider,
  reorderAiProviders,
  setAiProviderEnabled,
  setAiProviderSetupBaseUrl,
  setAiProviderSetupModel,
  type AiProviderStatus
} from "../db/ai-provider.ts";
import { clearTelegramInputSession } from "../db/telegram-input.ts";
import {
  deleteTelegramMessage,
  editTelegramMessage,
  sendTelegramMessage,
  type TelegramReplyMarkup
} from "./bot-api.ts";
import { AI_PROVIDER_TEMPLATES, findAiProviderTemplate } from "../ai/provider-templates.ts";
const AI_CALLBACK_PREFIX = "mk:ai:";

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
  | "ai_custom_setup_started"
  | "ai_base_url_saved"
  | "ai_model_saved"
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

  if (setup.stage === "base_url") {
    return saveCustomProviderBaseUrl(input, env, fetcher);
  }

  if (setup.stage === "model") {
    return saveCustomProviderModel(input, setup.baseUrl, env, fetcher);
  }

  let configured;
  try {
    const details = {
      baseUrl: setup.baseUrl,
      model: setup.model,
      apiKey: input.text,
      encryptionKey: env.AI_CONFIG_ENCRYPTION_KEY,
      responseFormat: setup.responseFormat,
      templateId: setup.templateId
    };
    configured = setup.intent === "add"
      ? await addAiProvider(env.DB, input.maintainerId, details)
      : await configureAiProvider(env.DB, input.maintainerId, details);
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

  const heading = setup.intent === "add" ? "Fallback AI provider added." : "AI provider configured.";
  await sendTelegramMessage({
    token: env.TELEGRAM_BOT_TOKEN,
    chatId: input.chatId,
    text: credentialMessageDeleted
      ? `${heading}\nBase URL: ${configured.baseUrl}\nModel: ${configured.model}`
      : `${heading}\nBase URL: ${configured.baseUrl}\nModel: ${configured.model}\nTelegram could not delete the API key message. Delete it manually from this chat.`,
    fetcher
  });

  return credentialMessageDeleted ? "ai_configured" : "ai_configured_key_retained";
}

export async function handleAiProviderTelegramCallback(
  {
    data,
    messageId,
    maintainerId,
    chatId,
    now
  }: {
    data: string;
    messageId: number;
    maintainerId: number;
    chatId: number;
    now: Date;
  },
  env: AiProviderTelegramEnv,
  fetcher?: typeof fetch
): Promise<AiProviderTelegramResult | null> {
  if (!data.startsWith(AI_CALLBACK_PREFIX)) {
    return null;
  }

  const action = data.slice(AI_CALLBACK_PREFIX.length);

  if (action === "show") {
    const status = await getAiProviderStatus(env.DB, maintainerId);
    await editTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId,
      messageId,
      ...aiMenuView(status),
      fetcher
    });
    return "ai_status";
  }

  if (action.startsWith("template:")) {
    const template = findAiProviderTemplate(action.slice("template:".length));
    if (template === null) throw new TypeError("Unsupported AI provider template");
    await clearTelegramInputSession(env.DB, maintainerId);
    const setup = await createAiProviderTemplateSetup(
      env.DB,
      maintainerId,
      { baseUrl: template.baseUrl, responseFormat: template.responseFormat, templateId: template.id },
      now
    );
    await editTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId,
      messageId,
      ...awaitingModelView(setup.baseUrl, template.defaultModel),
      fetcher
    });
    return "ai_setup_started";
  }

  if (action === "custom") {
    await clearTelegramInputSession(env.DB, maintainerId);
    await createCustomAiProviderSetup(env.DB, maintainerId, now);
    await editTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId,
      messageId,
      text: "Custom AI provider\n\nSend the HTTPS base URL in your next message.",
      replyMarkup: cancelSetupMarkup(),
      fetcher
    });
    return "ai_custom_setup_started";
  }

  if (action === "cancel") {
    await clearAiProviderSetup(env.DB, maintainerId);
    const status = await getAiProviderStatus(env.DB, maintainerId);
    await editTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId,
      messageId,
      ...aiMenuView(status),
      fetcher
    });
    return "ai_setup_cancelled";
  }

  if (action === "clear") {
    await clearAiProviderConfig(env.DB, maintainerId);
    await clearAiProviderSetup(env.DB, maintainerId);
    await editTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId,
      messageId,
      ...aiMenuView(null),
      fetcher
    });
    return "ai_config_cleared";
  }

  throw new TypeError("Unsupported AI provider callback data");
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
      ...aiMenuView(status),
      fetcher
    });
    return "ai_status";
  }

  if (action.startsWith("template:")) {
    const template = findAiProviderTemplate(action.slice("template:".length));
    if (template === null) throw new TypeError("Unsupported AI provider template");
    return startAiTemplateSetup(input, env, template, fetcher);
  }

  if (action === "list" || action === "providers") {
    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text: formatProviderList(await listAiProviderStatuses(env.DB, input.maintainerId)),
      fetcher
    });
    return "ai_status";
  }

  if (action === "add") {
    // Same wizard as first-time setup; the intent decides whether the finished
    // provider replaces the primary or joins the end of the fallback chain.
    await clearTelegramInputSession(env.DB, input.maintainerId);
    await createCustomAiProviderSetup(env.DB, input.maintainerId, input.now, "add");
    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text:
        "Adding a fallback AI provider.\nReviews try providers in order, so this one answers when the ones above it are rate-limited or down.\n\nSend the provider base URL (https://...), or /ai cancel.",
      fetcher
    });
    return "ai_setup_started";
  }

  const providerAction = /^(remove|delete|enable|disable)\s+([1-9][0-9]*)$/i.exec(argument);

  if (providerAction !== null) {
    const providerId = Number.parseInt(providerAction[2], 10);
    const verb = providerAction[1].toLowerCase();
    const applied =
      verb === "remove" || verb === "delete"
        ? await removeAiProvider(env.DB, input.maintainerId, providerId)
        : await setAiProviderEnabled(env.DB, input.maintainerId, providerId, verb === "enable");

    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text: applied
        ? formatProviderList(await listAiProviderStatuses(env.DB, input.maintainerId))
        : `No AI provider with ID ${providerId} is configured. Use /ai list to see them.`,
      fetcher
    });
    return "ai_status";
  }

  const reorder = /^reorder\s+((?:[1-9][0-9]*)(?:[\s,]+[1-9][0-9]*)*)$/i.exec(argument);

  if (reorder !== null) {
    const ids = reorder[1].split(/[\s,]+/).map((value) => Number.parseInt(value, 10));
    const applied = await reorderAiProviders(env.DB, input.maintainerId, ids);
    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text: applied
        ? formatProviderList(await listAiProviderStatuses(env.DB, input.maintainerId))
        : "Reorder needs every configured provider ID exactly once. Use /ai list to see them.",
      fetcher
    });
    return "ai_status";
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
      ...aiMenuView(null),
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
    ...aiMenuView(await getAiProviderStatus(env.DB, input.maintainerId)),
    fetcher
  });
  return "ai_help";
}

async function startAiSetup(
  input: AiProviderTelegramInput,
  env: AiProviderTelegramEnv,
  provider: { baseUrl: string; model: string; responseFormat?: "openai_chat" | "anthropic_messages"; templateId?: string | null },
  fetcher?: typeof fetch
): Promise<"ai_setup_started"> {
  await clearTelegramInputSession(env.DB, input.maintainerId);
  const setup = await createAiProviderSetup(env.DB, input.maintainerId, provider, input.now);

  await sendTelegramMessage({
    token: env.TELEGRAM_BOT_TOKEN,
    chatId: input.chatId,
    ...awaitingApiKeyView(setup.baseUrl, setup.model),
    fetcher
  });
  return "ai_setup_started";
}

async function startAiTemplateSetup(
  input: AiProviderTelegramInput,
  env: AiProviderTelegramEnv,
  template: { baseUrl: string; defaultModel: string; responseFormat: "openai_chat" | "anthropic_messages"; id: string; name: string },
  fetcher?: typeof fetch
): Promise<"ai_setup_started"> {
  await clearTelegramInputSession(env.DB, input.maintainerId);
  const setup = await createAiProviderTemplateSetup(
    env.DB,
    input.maintainerId,
    { baseUrl: template.baseUrl, responseFormat: template.responseFormat, templateId: template.id },
    input.now
  );
  await sendTelegramMessage({
    token: env.TELEGRAM_BOT_TOKEN,
    chatId: input.chatId,
    ...awaitingModelView(setup.baseUrl, template.defaultModel, template.name),
    fetcher
  });
  return "ai_setup_started";
}

async function saveCustomProviderBaseUrl(
  input: AiProviderTelegramInput,
  env: AiProviderTelegramEnv,
  fetcher?: typeof fetch
): Promise<"ai_custom_setup_started" | "ai_base_url_saved"> {
  let baseUrl: string | null;

  try {
    baseUrl = await setAiProviderSetupBaseUrl(
      env.DB,
      input.maintainerId,
      input.text ?? "",
      input.now
    );
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }

    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text: "Base URL rejected. Send an HTTPS URL without credentials, query, or hash.",
      replyMarkup: cancelSetupMarkup(),
      fetcher
    });
    return "ai_custom_setup_started";
  }

  if (baseUrl === null) {
    throw new Error("AI provider base URL setup session was not available");
  }

  await sendTelegramMessage({
    token: env.TELEGRAM_BOT_TOKEN,
    chatId: input.chatId,
    text: `Custom AI provider\nBase URL: ${baseUrl}\n\nSend the model name in your next message.`,
    replyMarkup: cancelSetupMarkup(),
    fetcher
  });
  return "ai_base_url_saved";
}

async function saveCustomProviderModel(
  input: AiProviderTelegramInput,
  baseUrl: string,
  env: AiProviderTelegramEnv,
  fetcher?: typeof fetch
): Promise<"ai_base_url_saved" | "ai_model_saved"> {
  let model: string | null;

  try {
    model = await setAiProviderSetupModel(
      env.DB,
      input.maintainerId,
      input.text ?? "",
      input.now
    );
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }

    await sendTelegramMessage({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: input.chatId,
      text: "Model rejected. Send a single model name without spaces.",
      replyMarkup: cancelSetupMarkup(),
      fetcher
    });
    return "ai_base_url_saved";
  }

  if (model === null) {
    throw new Error("AI provider model setup session was not available");
  }

  await sendTelegramMessage({
    token: env.TELEGRAM_BOT_TOKEN,
    chatId: input.chatId,
    ...awaitingApiKeyView(baseUrl, model),
    fetcher
  });
  return "ai_model_saved";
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

function aiMenuView(status: AiProviderStatus | null): {
  text: string;
  replyMarkup: TelegramReplyMarkup;
} {
  const statusText = status === null
    ? "AI provider - not configured"
    : [
        "AI provider - configured",
        `Base URL: ${status.baseUrl}`,
        `Model: ${status.model}`
      ].join("\n");
  const inlineKeyboard: TelegramReplyMarkup["inline_keyboard"] = [
    ...AI_PROVIDER_TEMPLATES.map((template) => [{ text: template.name, callback_data: `${AI_CALLBACK_PREFIX}template:${template.id}` }]),
    [{ text: "Custom provider", callback_data: `${AI_CALLBACK_PREFIX}custom` }]
  ];

  if (status !== null) {
    inlineKeyboard.push([
      { text: "Clear provider", callback_data: `${AI_CALLBACK_PREFIX}clear` }
    ]);
  }

  return {
    text: `${statusText}\n\nChoose a provider template or configure a custom OpenAI-compatible endpoint.`,
    replyMarkup: { inline_keyboard: inlineKeyboard }
  };
}

function awaitingApiKeyView(baseUrl: string, model: string): {
  text: string;
  replyMarkup: TelegramReplyMarkup;
} {
  return {
    text: [
      "AI provider setup - awaiting API key",
      `Base URL: ${baseUrl}`,
      `Model: ${model}`,
      "",
      "Send only the API key in your next message within 10 minutes.",
      "MergeKeeper will encrypt it and delete that message."
    ].join("\n"),
    replyMarkup: cancelSetupMarkup()
  };
}

function awaitingModelView(baseUrl: string, exampleModel: string, providerName = "AI provider"): {
  text: string;
  replyMarkup: TelegramReplyMarkup;
} {
  return {
    text: [
      `${providerName} setup - choose model`,
      `Base URL: ${baseUrl}`,
      `Example model: ${exampleModel}`,
      "",
      "Send the model name in your next message.",
      "Then MergeKeeper will ask for the API key."
    ].join("\n"),
    replyMarkup: cancelSetupMarkup()
  };
}

function formatProviderList(
  providers: Array<{ id: number; priority: number; label: string | null; enabled: boolean; baseUrl: string; model: string }>
): string {
  if (providers.length === 0) {
    return "No AI provider is configured. Use /ai to connect one.";
  }

  return [
    "AI providers, in fallback order:",
    ...providers.map((provider) =>
      `${provider.priority}. ${provider.label ?? provider.model} (ID ${provider.id})` +
      `${provider.enabled ? "" : " — disabled"}\n   ${provider.baseUrl}`
    ),
    "",
    "/ai add — add a fallback",
    "/ai remove <id> · /ai disable <id> · /ai enable <id>",
    "/ai reorder <id> <id> ... — set the order reviews try them in"
  ].join("\n");
}

function cancelSetupMarkup(): TelegramReplyMarkup {
  return {
    inline_keyboard: [[
      { text: "Cancel", callback_data: `${AI_CALLBACK_PREFIX}cancel` }
    ]]
  };
}
