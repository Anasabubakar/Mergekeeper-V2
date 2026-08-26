import { createHash, timingSafeEqual } from "node:crypto";

import {
  claimMaintainerInvite,
  createGitHubConnectionState,
  createMaintainerInvite,
  findMaintainerByTelegramUserId,
  setMaintainerAgentEnabled
} from "../db/onboarding.ts";
import {
  findRepositoryByFullName,
  findRepositoryById,
  findIssueControl,
  findPullRequestControl,
  findPullRequestEventByNumber,
  upsertAgentMemory,
  listActiveRepositories,
  updateRepositoryConfig,
  upsertIssueControl,
  upsertPullRequestHold,
  upsertIssueAssignment,
  claimTelegramUpdate,
  cancelPendingMergeIntents,
  cancelTelegramBatch,
  type RepositoryRow
} from "../db/operations.ts";
import {
  clearTelegramInputSession,
  getTelegramInputSession
} from "../db/telegram-input.ts";
import {
  handleAiProviderTelegramCallback,
  handleAiProviderTelegramInput
} from "./ai-provider.ts";
import {
  parseAssignmentInstruction,
  type AssignmentInstruction
} from "./assignment-instruction.ts";
import {
  answerTelegramCallbackQuery,
  deleteTelegramMessage,
  sendTelegramMessage,
  setTelegramWebhook
} from "./bot-api.ts";
import {
  handleRepositoryMenuCallback,
  sendMaintainerStatus,
  sendRepositoryOwners,
  sendTelegramHelp
} from "./repository-menu.ts";
import {
  parseRepositoryCommand,
  type RepositoryCommand
} from "./repository-command.ts";
import {
  handleMcpTelegramCallback,
  handleMcpTelegramInput,
  sendMcpOwners
} from "./mcp-menu.ts";
import { parseMaintainerControl, type MaintainerControl } from "./maintainer-controls.ts";
import { handleConversationalTelegramMessage } from "./conversation-agent.ts";
import { parsePullRequestActionCommand } from "./pull-request-action-command.ts";
import { handlePullRequestAction } from "./pull-request-action.ts";
import { handleGroupTelegramMessage, handlePrivateGroupReviewCommand, handleTelegramGroupSettingsCallback, parsePrivateGroupReviewCommand, registerTelegramGroupMembership, sendTelegramGroupSettings } from "./group-review.ts";
import { createGitHubInstallationToken } from "../github/app-auth.ts";
import { listGitHubOpenPullRequests } from "../github/pull-request-client.ts";

const MAX_TELEGRAM_PAYLOAD_BYTES = 1024 * 1024;
const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
const INVITE_PREFIX = "invite_";
const JSON_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8"
} as const;

type TelegramWebhookEnv = Pick<
  Env,
  | "AI_CONFIG_ENCRYPTION_KEY"
  | "DB"
  | "GITHUB_APP_ID"
  | "GITHUB_APP_PRIVATE_KEY"
  | "GITHUB_WEBHOOK_SECRET"
  | "GITHUB_APP_SLUG"
  | "TELEGRAM_BOT_TOKEN"
  | "TELEGRAM_BOT_USERNAME"
  | "TELEGRAM_MAINTAINER_ID"
  | "TELEGRAM_WEBHOOK_SECRET"
  | "REPOSITORY_AGENT"
>;

export interface TelegramWebhookDependencies {
  now?: Date;
  aiFetcher?: typeof fetch;
  githubFetcher?: typeof fetch;
  telegramFetcher?: typeof fetch;
  waitUntil?: (promise: Promise<void>) => void;
}

export async function handleTelegramWebhook(
  request: Request,
  env: TelegramWebhookEnv,
  dependencies: TelegramWebhookDependencies = {}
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
  console.log(
    JSON.stringify({
      log: "telegram_webhook_received",
      chatId: metadata.chatId,
      chatType: metadata.chatType as "group" | "supergroup",
      messageType: metadata.messageType,
      senderId: metadata.senderId,
      updateId: metadata.updateId
    })
  );

  // Telegram retries a webhook when processing takes too long. Claim the
  // update before doing any work so a retry cannot start a second review job.
  if (dependencies.waitUntil !== undefined && metadata.updateId !== null) {
    const claimed = await claimTelegramUpdate(env.DB, metadata.updateId, dependencies.now ?? new Date());
    if (!claimed) {
      return jsonResponse({ accepted: true, ignored: "duplicate_update" }, 200);
    }
  }

  const isGroupChat = metadata.chatType === "group" || metadata.chatType === "supergroup";
  const groupMaintainer = isGroupChat && metadata.senderId !== null
    ? await findMaintainerByTelegramUserId(env.DB, metadata.senderId)
    : null;
  const groupCommand = parseCommand(metadata.text);
  const groupReviewControlRequest = /^(?:\/mergekeeper(?:@[A-Za-z0-9_]{1,32})?\s+group-reviews\s+(?:on|off|enable|disable)|\/mergekeeper[-_](?:on|off)(?:@[A-Za-z0-9_]{1,32})?)$/i.test(metadata.text?.trim() ?? "");
  const groupCommandRequest = isGroupChat && groupMaintainer !== null && (metadata.callbackQueryId !== null || (groupCommand !== null && !groupReviewControlRequest));
  if (isGroupChat && dependencies.waitUntil !== undefined) {
    dependencies = {
      ...dependencies,
      telegramFetcher: createGroupTelegramFetcher({
        fetcher: dependencies.telegramFetcher,
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: metadata.chatId,
        waitUntil: dependencies.waitUntil
      })
    };
  }

  if (metadata.membershipStatus !== null && isGroupChat && metadata.chatId !== null) {
    const maintainer = metadata.senderId === null ? null : await findMaintainerByTelegramUserId(env.DB, metadata.senderId);
    await registerTelegramGroupMembership({
      database: env.DB,
      chatId: metadata.chatId,
      title: metadata.groupTitle,
      username: metadata.groupUsername,
      chatType: metadata.chatType as "group" | "supergroup",
      maintainerId: maintainer?.id,
      active: metadata.membershipStatus === "member" || metadata.membershipStatus === "administrator"
    });
    return jsonResponse({ accepted: true, handled: "group_membership_recorded" }, 202);
  }

  if (isGroupChat && !groupCommandRequest) {
    const handled = await handleGroupTelegramMessage({
      database: env.DB,
      env,
      chatId: metadata.chatId as number,
      messageId: metadata.messageId,
      senderId: metadata.senderId,
      text: metadata.text,
      entities: metadata.entities,
      botUsername: env.TELEGRAM_BOT_USERNAME,
      token: env.TELEGRAM_BOT_TOKEN,
      githubFetcher: dependencies.githubFetcher,
      aiFetcher: dependencies.aiFetcher,
      telegramFetcher: dependencies.telegramFetcher,
      groupTitle: metadata.groupTitle,
      groupUsername: metadata.groupUsername,
      chatType: metadata.chatType as "group" | "supergroup",
      waitUntil: dependencies.waitUntil
    });
    return jsonResponse(
      handled === "group_review_ignored"
        ? { accepted: true, ignored: "non_private_chat" }
        : { accepted: true, handled },
      handled === "group_review_ignored" ? 200 : 202
    );
  }

  if (
    (metadata.chatType !== "private" && groupMaintainer === null) ||
    metadata.senderId === null ||
    metadata.chatId === null ||
    (metadata.chatType === "private" && metadata.chatId !== metadata.senderId)
  ) {
    return jsonResponse({ accepted: true, ignored: "non_private_chat" }, 200);
  }

  const now = dependencies.now ?? new Date();
  const command = parseCommand(metadata.text);

  try {
    const maintainer = groupMaintainer ?? await findMaintainerByTelegramUserId(env.DB, metadata.senderId);

    if (maintainer === null) {
      return handleUnclaimedTelegramUser({
        command,
        database: env.DB,
        fetcher: dependencies.telegramFetcher,
        now,
        senderId: metadata.senderId,
        token: env.TELEGRAM_BOT_TOKEN,
        username: env.TELEGRAM_BOT_USERNAME,
        chatId: metadata.chatId
      });
    }

    if (metadata.text !== null && isStopBatchRequest(metadata.text)) {
      await cancelTelegramBatch(env.DB, maintainer.id, now);
      const droppedIntents = await cancelPendingMergeIntents(env.DB, maintainer.id, undefined, now);
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: metadata.chatId,
        text: "Stopping the active batch. The PR currently being reviewed may finish, but no additional PRs will be started." +
          (droppedIntents === 0 ? "" : `\nDropped ${droppedIntents} queued merge${droppedIntents === 1 ? "" : "s"} waiting on CI.`),
        fetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled: "batch_stop_requested" }, 202);
    }

    if (metadata.callbackQueryId !== null) {
      const callbackData = metadata.callbackData;

      if (callbackData === null || metadata.messageId === null) {
        await answerTelegramCallbackQuery({
          token: env.TELEGRAM_BOT_TOKEN,
          callbackQueryId: metadata.callbackQueryId,
          text: "This control is no longer available.",
          fetcher: dependencies.telegramFetcher
        });
        return jsonResponse({ accepted: true, handled: "callback_invalid" }, 202);
      }

      await answerTelegramCallbackQuery({
        token: env.TELEGRAM_BOT_TOKEN,
        callbackQueryId: metadata.callbackQueryId,
        fetcher: dependencies.telegramFetcher
      });
      const aiHandled = await handleAiProviderTelegramCallback(
        {
          data: callbackData,
          messageId: metadata.messageId,
          maintainerId: maintainer.id,
          chatId: metadata.chatId,
          now
        },
        env,
        dependencies.telegramFetcher
      );

      if (aiHandled !== null) {
        return jsonResponse({ accepted: true, handled: aiHandled }, 202);
      }

      const mcpHandled = await handleMcpTelegramCallback({
        data: callbackData,
        messageId: metadata.messageId,
        context: {
          database: env.DB,
          maintainerId: maintainer.id,
          chatId: metadata.chatId,
          token: env.TELEGRAM_BOT_TOKEN,
          callbackHost: new URL(request.url).origin,
          repositoryAgentNamespace: env.REPOSITORY_AGENT,
          fetcher: dependencies.telegramFetcher
        }
      });

      if (mcpHandled !== null) {
        return jsonResponse({ accepted: true, handled: mcpHandled }, 202);
      }

      const groupSettingsHandled = await handleTelegramGroupSettingsCallback({
        data: callbackData,
        database: env.DB,
        maintainerId: maintainer.id,
        chatId: metadata.chatId,
        messageId: metadata.messageId,
        token: env.TELEGRAM_BOT_TOKEN,
        telegramFetcher: dependencies.telegramFetcher
      });
      if (groupSettingsHandled !== null) return jsonResponse({ accepted: true, handled: groupSettingsHandled }, 202);
      if (callbackData === "mk:groups") {
        await sendTelegramGroupSettings({ database: env.DB, maintainerId: maintainer.id, chatId: metadata.chatId, token: env.TELEGRAM_BOT_TOKEN, telegramFetcher: dependencies.telegramFetcher });
        return jsonResponse({ accepted: true, handled: "group_settings_shown" }, 202);
      }

      const controlHandled = await handleMaintainerControlCallback({
        data: callbackData,
        database: env.DB,
        maintainerId: maintainer.id,
        chatId: metadata.chatId,
        token: env.TELEGRAM_BOT_TOKEN,
        fetcher: dependencies.telegramFetcher
      });
      if (controlHandled !== null) {
        return jsonResponse({ accepted: true, handled: controlHandled }, 202);
      }

      const aiConfigured = maintainer.ai_api_key_ciphertext !== null;
      const handled = await handleRepositoryMenuCallback({
        data: callbackData,
        messageId: metadata.messageId,
        database: env.DB,
        maintainerId: maintainer.id,
        aiConfigured,
        agentEnabled: maintainer.agent_enabled === 1,
        chatId: metadata.chatId,
        token: env.TELEGRAM_BOT_TOKEN,
        fetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled }, 202);
    }

    if (command?.name === "help" || command?.name === "start") {
      await sendTelegramHelp({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: metadata.chatId,
        fetcher: dependencies.telegramFetcher
      });
      await syncTelegramWebhook(request, env, dependencies.telegramFetcher);
      return jsonResponse({ accepted: true, handled: command.name === "start" ? "start" : "help" }, 202);
    }

    if (command?.name === "status") {
      await sendMaintainerStatus({
        database: env.DB,
        maintainerId: maintainer.id,
        aiConfigured: maintainer.ai_api_key_ciphertext !== null,
        agentEnabled: maintainer.agent_enabled === 1,
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: metadata.chatId,
        fetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled: "status" }, 202);
    }

    if (command?.name === "on" || command?.name === "off") {
      const enable = command.name === "on";

      if (maintainer.agent_enabled === (enable ? 1 : 0)) {
        await sendTelegramMessage({
          token: env.TELEGRAM_BOT_TOKEN,
          chatId: metadata.chatId,
          text: enable
            ? "MergeKeeper is already on."
            : "MergeKeeper is already off.",
          fetcher: dependencies.telegramFetcher
        });
        return jsonResponse({ accepted: true, handled: enable ? "already_on" : "already_off" }, 202);
      }

      await setMaintainerAgentEnabled(env.DB, maintainer.id, enable);
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: metadata.chatId,
        text: enable
          ? "MergeKeeper is on. GitHub webhooks will be processed automatically again."
          : "MergeKeeper is off. GitHub webhooks for your repositories will be ignored until /on — no reviews, comments, or merges will happen, and no KV/D1 usage will be spent on them.",
        fetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled: enable ? "agent_on" : "agent_off" }, 202);
    }

    if (command?.name === "check") {
      const repository = await resolveControlRepository(env.DB, maintainer.id, command.argument?.trim() || null);
      if (repository === "repository_required") {
        await sendTelegramMessage({ token: env.TELEGRAM_BOT_TOKEN, chatId: metadata.chatId, text: "Which repository? Use /check owner/repo.", fetcher: dependencies.telegramFetcher });
        return jsonResponse({ accepted: true, handled: "check_repository_required" }, 202);
      }
      if (repository === "not_connected") {
        await sendTelegramMessage({ token: env.TELEGRAM_BOT_TOKEN, chatId: metadata.chatId, text: `Repository not connected - ${command.argument?.trim() || "no active repositories"}`, fetcher: dependencies.telegramFetcher });
        return jsonResponse({ accepted: true, handled: "check_repository_not_connected" }, 202);
      }
      await sendTelegramMessage({ token: env.TELEGRAM_BOT_TOKEN, chatId: metadata.chatId, text: `Checking open PRs in ${repository.full_name}...`, fetcher: dependencies.telegramFetcher });
      try {
        const installationToken = await createGitHubInstallationToken({
          appId: env.GITHUB_APP_ID,
          installationId: repository.github_installation_id,
          privateKey: env.GITHUB_APP_PRIVATE_KEY,
          fetcher: dependencies.githubFetcher
        });
        const pullRequests = await listGitHubOpenPullRequests({
          owner: repository.owner,
          repository: repository.name,
          token: installationToken.token,
          fetcher: dependencies.githubFetcher
        });
        const lines = [`MergeKeeper check - ${repository.full_name}`, `Open PRs: ${pullRequests.length}`, `Auto-merge: ${repository.merge_permission === 1 ? "enabled" : "disabled"}`, ""];
        if (pullRequests.length === 0) {
          lines.push("No open pull requests.");
        } else {
          for (const pullRequest of pullRequests) {
            const event = await findPullRequestEventByNumber(env.DB, maintainer.id, repository.id, pullRequest.number);
            const reviewState = event === null
              ? "not seen by MergeKeeper"
              : event.last_reviewed_head_sha !== pullRequest.headSha
                ? `updated since review (${event.status})`
                : event.status;
            const ci = event?.ci_status ?? "unknown";
            const mergeability = pullRequest.mergeable === null ? "unknown" : pullRequest.mergeable ? "mergeable" : "conflicts";
            lines.push(`#${pullRequest.number} - ${reviewState}; CI ${ci}; ${mergeability}${pullRequest.draft ? "; draft" : ""}`);
          }
        }
        await sendTelegramMessageChunks({
          token: env.TELEGRAM_BOT_TOKEN,
          chatId: metadata.chatId,
          lines,
          fetcher: dependencies.telegramFetcher ?? fetch
        });
        return jsonResponse({ accepted: true, handled: "check_completed", repository: repository.full_name, pullRequests: pullRequests.length }, 202);
      } catch (error) {
        console.error(JSON.stringify({ log: "telegram_check_failed", maintainerId: maintainer.id, repository: repository.full_name, message: error instanceof Error ? error.message : "unknown_error" }));
        await sendTelegramMessage({ token: env.TELEGRAM_BOT_TOKEN, chatId: metadata.chatId, text: `Check failed for ${repository.full_name}. ${error instanceof Error ? error.message : "GitHub status could not be read."}`, fetcher: dependencies.telegramFetcher });
        return jsonResponse({ accepted: true, handled: "check_failed" }, 202);
      }
    }

    if (command?.name === "groups") {
      const handled = await sendTelegramGroupSettings({ database: env.DB, maintainerId: maintainer.id, chatId: metadata.chatId, token: env.TELEGRAM_BOT_TOKEN, telegramFetcher: dependencies.telegramFetcher });
      await syncTelegramWebhook(request, env, dependencies.telegramFetcher);
      return jsonResponse({ accepted: true, handled }, 202);
    }

    const privateGroupReviewCommand = parsePrivateGroupReviewCommand(metadata.text);
    if (privateGroupReviewCommand !== null) {
      const handled = await handlePrivateGroupReviewCommand({
        database: env.DB,
        maintainerId: maintainer.id,
        chatId: metadata.chatId,
        command: privateGroupReviewCommand,
        token: env.TELEGRAM_BOT_TOKEN,
        telegramFetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled }, 202);
    }

    if (command?.name === "mcp") {
      await sendMcpOwners({
        database: env.DB,
        maintainerId: maintainer.id,
        chatId: metadata.chatId,
        token: env.TELEGRAM_BOT_TOKEN,
        callbackHost: new URL(request.url).origin,
        repositoryAgentNamespace: env.REPOSITORY_AGENT,
        fetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled: "mcp_menu_shown" }, 202);
    }

    const assignmentInstruction = parseAssignmentInstruction(metadata.text);

    const pullRequestAction = parsePullRequestActionCommand(metadata.text);
    if (pullRequestAction !== null) {
      const handled = await handlePullRequestAction({
        command: pullRequestAction,
        database: env.DB,
        maintainerId: maintainer.id,
        chatId: metadata.chatId,
        token: env.TELEGRAM_BOT_TOKEN,
        githubAppId: env.GITHUB_APP_ID,
        githubPrivateKey: env.GITHUB_APP_PRIVATE_KEY,
        fetcher: dependencies.githubFetcher,
        telegramFetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled }, 202);
    }

    const maintainerControl = parseMaintainerControl(metadata.text);
    if (maintainerControl !== null) {
      return handleMaintainerControl({
        control: maintainerControl,
        database: env.DB,
        maintainerId: maintainer.id,
        chatId: metadata.chatId,
        token: env.TELEGRAM_BOT_TOKEN,
        fetcher: dependencies.telegramFetcher
      });
    }

    if (assignmentInstruction !== null) {
      return handleAssignmentInstruction({
        instruction: assignmentInstruction,
        database: env.DB,
        maintainerId: maintainer.id,
        chatId: metadata.chatId,
        token: env.TELEGRAM_BOT_TOKEN,
        fetcher: dependencies.telegramFetcher
      });
    }

    if (command?.name === "repo") {
      const repositoryCommand = parseRepositoryCommand(command.argument);

      if (repositoryCommand === null) {
        await sendRepositoryOwners({
          database: env.DB,
          maintainerId: maintainer.id,
          token: env.TELEGRAM_BOT_TOKEN,
          chatId: metadata.chatId,
          fetcher: dependencies.telegramFetcher
        });
        return jsonResponse({ accepted: true, handled: "repository_menu_shown" }, 202);
      }

      return handleRepositoryCommand({
        command: repositoryCommand,
        database: env.DB,
        maintainerId: maintainer.id,
        chatId: metadata.chatId,
        token: env.TELEGRAM_BOT_TOKEN,
        fetcher: dependencies.telegramFetcher
      });
    }

    const aiResult = await handleAiProviderTelegramInput(
      {
        command,
        text: metadata.text,
        messageId: metadata.messageId,
        maintainerId: maintainer.id,
        chatId: metadata.chatId,
        now
      },
      env,
      dependencies.telegramFetcher
    );

    if (aiResult !== null) {
      return jsonResponse({ accepted: true, handled: aiResult }, 202);
    }

    if (command === null && metadata.text !== null) {
      const inputSession = await getTelegramInputSession(env.DB, maintainer.id);

      if (inputSession !== null) {
        if (inputSession.inputKind === "remote_mcp_url") {
          const mcpResult = await handleMcpTelegramInput({
            text: metadata.text,
            session: inputSession,
            context: {
              database: env.DB,
              maintainerId: maintainer.id,
              chatId: metadata.chatId,
              token: env.TELEGRAM_BOT_TOKEN,
              callbackHost: new URL(request.url).origin,
              repositoryAgentNamespace: env.REPOSITORY_AGENT,
              fetcher: dependencies.telegramFetcher
            }
          });
          return jsonResponse({ accepted: true, handled: mcpResult }, 202);
        }

        const repository = await findRepositoryByFullName(
          env.DB,
          maintainer.id,
          inputSession.repositoryFullName
        );

        if (repository !== null && repository.active === 1) {
          const updated = await updateRepositoryConfig(
            env.DB,
            maintainer.id,
            repository.github_repository_id,
            {
              mergePermission: repository.merge_permission === 1,
              mergeMethod: repository.merge_method,
              reviewStrictness: repository.review_strictness ?? "standard",
              customGuidance: metadata.text.trim()
            }
          );
          await clearTelegramInputSession(env.DB, maintainer.id);
          await sendTelegramMessage({
            token: env.TELEGRAM_BOT_TOKEN,
            chatId: metadata.chatId,
            text: `Guidance saved - ${updated?.full_name ?? inputSession.repositoryFullName}`,
            fetcher: dependencies.telegramFetcher
          });
          return jsonResponse({ accepted: true, handled: "repository_guidance_saved" }, 202);
        }

        await clearTelegramInputSession(env.DB, maintainer.id);
      }
    }

    if (command === null && metadata.text !== null) {
      const processConversation = () => handleConversationalTelegramMessage({
          database: env.DB,
          maintainerId: maintainer.id,
          encryptionKey: env.AI_CONFIG_ENCRYPTION_KEY,
          text: metadata.text as string,
          contextText: metadata.replyToText,
          aiFetcher: dependencies.aiFetcher,
          chatId: metadata.chatId as number,
          token: env.TELEGRAM_BOT_TOKEN,
          githubAppId: env.GITHUB_APP_ID,
          githubPrivateKey: env.GITHUB_APP_PRIVATE_KEY,
          githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET,
          githubFetcher: dependencies.githubFetcher,
          fetcher: dependencies.telegramFetcher
        });
      if (dependencies.waitUntil !== undefined) {
        dependencies.waitUntil(processConversation().then(() => undefined));
        return jsonResponse({ accepted: true, handled: "conversation_queued" }, 202);
      }
      const handled = await processConversation();
      return jsonResponse({ accepted: true, handled }, 202);
    }

    if (command?.name === "invite") {
      if (String(maintainer.telegram_user_id) !== env.TELEGRAM_MAINTAINER_ID) {
        await sendTelegramMessage({
          token: env.TELEGRAM_BOT_TOKEN,
          chatId: metadata.chatId,
          text: "Only the root maintainer can create invites.",
          fetcher: dependencies.telegramFetcher
        });
        return jsonResponse({ accepted: true, handled: "invite_denied" }, 202);
      }

      const invite = await createMaintainerInvite(env.DB, maintainer.id, now);
      const link = `https://t.me/${env.TELEGRAM_BOT_USERNAME}?start=${INVITE_PREFIX}${invite.token}`;
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: metadata.chatId,
        text: `Invite link (valid for 24 hours):\n${link}`,
        fetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled: "invite_created" }, 202);
    }

    if (command?.name === "connect") {
      const state = await createGitHubConnectionState(env.DB, maintainer.id, now);
      const githubUrl = new URL(
        `https://github.com/apps/${encodeURIComponent(env.GITHUB_APP_SLUG)}/installations/new`
      );
      githubUrl.searchParams.set("state", state.token);
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: metadata.chatId,
        text: `Connect GitHub installation (valid for 10 minutes):\n${githubUrl}`,
        fetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled: "connect_created" }, 202);
    }

    if (command !== null) {
      await sendTelegramHelp({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: metadata.chatId,
        fetcher: dependencies.telegramFetcher
      });
      return jsonResponse({ accepted: true, handled: "command_guide_shown" }, 202);
    }

    return jsonResponse({ accepted: true, handled: "message" }, 202);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "telegram_command_failed",
        command: command?.name ?? null,
        senderId: metadata.senderId,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );
    return jsonResponse({ error: "command_failed" }, 500);
  }
}

async function sendTelegramMessageChunks({
  token,
  chatId,
  lines,
  fetcher
}: {
  token: string;
  chatId: number;
  lines: string[];
  fetcher: typeof fetch;
}): Promise<void> {
  const maxLength = 3900;
  const chunks: string[] = [];
  let current = "";

  for (const line of lines) {
    const candidate = current.length === 0 ? line : current + "\n" + line;
    if (candidate.length <= maxLength) {
      current = candidate;
      continue;
    }
    if (current.length > 0) chunks.push(current);
    current = line.slice(0, maxLength);
  }
  if (current.length > 0) chunks.push(current);

  for (const chunk of chunks) {
    await sendTelegramMessage({ token, chatId, text: chunk, fetcher });
  }
}

async function handleRepositoryCommand({
  command,
  database,
  maintainerId,
  chatId,
  token,
  fetcher
}: {
  command: RepositoryCommand;
  database: D1Database;
  maintainerId: number;
  chatId: number;
  token: string;
  fetcher?: typeof fetch;
}): Promise<Response> {
  const repository = await findRepositoryByFullName(
    database,
    maintainerId,
    command.repository
  );

  if (repository === null || repository.active !== 1) {
    await sendTelegramMessage({
      token,
      chatId,
      text: `Repository not connected — ${command.repository}`,
      fetcher
    });
    return jsonResponse({ accepted: true, handled: "repository_not_connected" }, 202);
  }

  if (command.action === "show") {
    await sendTelegramMessage({
      token,
      chatId,
      text: formatRepositorySettings(repository),
      fetcher
    });
    return jsonResponse({ accepted: true, handled: "repository_settings_shown" }, 202);
  }

  const config = {
    mergePermission: repository.merge_permission === 1,
    mergeMethod: repository.merge_method,
    reviewStrictness: repository.review_strictness ?? "standard",
    customGuidance: repository.custom_guidance
  };
  let setting: string;
  let value: string;

  if (command.action === "merge") {
    config.mergePermission = command.value;
    setting = "Merge";
    value = command.value ? "on" : "off";
  } else if (command.action === "method") {
    config.mergeMethod = command.value;
    setting = "Method";
    value = command.value;
  } else if (command.action === "strictness") {
    config.reviewStrictness = command.value;
    setting = "Strictness";
    value = command.value;
  } else {
    config.customGuidance = command.value;
    setting = "Guidance";
    value = command.value ?? "none";
  }

  const updated = await updateRepositoryConfig(
    database,
    maintainerId,
    repository.github_repository_id,
    config
  );

  if (updated === null || updated.active !== 1) {
    throw new Error("Repository was not available after configuration update");
  }

  await sendTelegramMessage({
    token,
    chatId,
    text: `Repository updated — ${updated.full_name}\n${setting}: ${value}`,
    fetcher
  });
  return jsonResponse({ accepted: true, handled: "repository_settings_updated" }, 202);
}

function formatRepositorySettings(repository: RepositoryRow): string {
  return [
    `Repository settings — ${repository.full_name}`,
    `Merge: ${repository.merge_permission === 1 ? "on" : "off"}`,
    `Method: ${repository.merge_method}`,
    `Strictness: ${repository.review_strictness ?? "standard"}`,
    `Guidance: ${repository.custom_guidance ?? "none"}`
  ].join("\n");
}

async function handleAssignmentInstruction({
  instruction,
  database,
  maintainerId,
  chatId,
  token,
  fetcher
}: {
  instruction: AssignmentInstruction;
  database: D1Database;
  maintainerId: number;
  chatId: number;
  token: string;
  fetcher?: typeof fetch;
}): Promise<Response> {
  const repository = await resolveAssignmentRepository(
    database,
    maintainerId,
    instruction.repository
  );

  if (repository === "repository_required") {
    await sendTelegramMessage({
      token,
      chatId,
      text: [
        "Which repository? Reply with owner/repo, for example:",
        `AfriWage/AfriWage issue #${instruction.issueNumber} is assigned to @${instruction.assigneeHandle}`
      ].join("\n"),
      fetcher
    });
    return jsonResponse({ accepted: true, handled: "assignment_repository_required" }, 202);
  }

  if (repository === "not_connected") {
    await sendTelegramMessage({
      token,
      chatId,
      text: `Repository not connected — ${instruction.repository ?? "no active repositories"}`,
      fetcher
    });
    return jsonResponse({ accepted: true, handled: "assignment_repository_not_connected" }, 202);
  }

  await upsertIssueAssignment(database, maintainerId, repository.id, {
    issueNumber: instruction.issueNumber,
    assigneeHandle: instruction.assigneeHandle
  });
  await upsertAgentMemory(database, maintainerId, repository.id, {
    memoryKind: "assignment",
    content: `Issue #${instruction.issueNumber} is assigned to @${instruction.assigneeHandle}.`,
    source: "telegram",
    sourceRef: `assignment:${repository.full_name}#${instruction.issueNumber}`
  });
  await sendTelegramMessage({
    token,
    chatId,
    text: [
      `Assignment saved — ${repository.full_name} #${instruction.issueNumber}`,
      `Assignee: @${instruction.assigneeHandle}`
    ].join("\n"),
    fetcher
  });
  return jsonResponse({ accepted: true, handled: "assignment_saved" }, 202);
}

async function handleMaintainerControl({
  control,
  database,
  maintainerId,
  chatId,
  token,
  fetcher
}: {
  control: MaintainerControl;
  database: D1Database;
  maintainerId: number;
  chatId: number;
  token: string;
  fetcher?: typeof fetch;
}): Promise<Response> {
  const repository = await resolveControlRepository(database, maintainerId, control.repository);
  if (repository === "repository_required") {
    await sendTelegramMessage({ token, chatId, text: "Which repository? Include owner/repo in the command.", fetcher });
    return jsonResponse({ accepted: true, handled: "control_repository_required" }, 202);
  }
  if (repository === "not_connected") {
    await sendTelegramMessage({ token, chatId, text: `Repository not connected - ${control.repository ?? "no active repositories"}`, fetcher });
    return jsonResponse({ accepted: true, handled: "control_repository_not_connected" }, 202);
  }

  if (control.kind === "scope") {
    await upsertIssueControl(database, maintainerId, repository.id, control.issueNumber, { scopeNote: control.note });
    await upsertAgentMemory(database, maintainerId, repository.id, {
      memoryKind: "scope_note",
      content: `Issue #${control.issueNumber} maintainer scope note: ${control.note}`,
      source: "telegram",
      sourceRef: `scope:${repository.full_name}#${control.issueNumber}`
    });
    await sendTelegramMessage({ token, chatId, text: `Scope note saved - ${repository.full_name} #${control.issueNumber}\n${control.note}`, fetcher });
    return jsonResponse({ accepted: true, handled: "issue_scope_saved" }, 202);
  }
  if (control.kind === "prioritize") {
    await upsertIssueControl(database, maintainerId, repository.id, control.issueNumber, { priority: true });
    await upsertAgentMemory(database, maintainerId, repository.id, {
      memoryKind: "priority",
      content: `Issue #${control.issueNumber} is prioritized by the maintainer.`,
      source: "telegram",
      sourceRef: `priority:${repository.full_name}#${control.issueNumber}`
    });
    await sendTelegramMessage({ token, chatId, text: `Issue prioritized - ${repository.full_name} #${control.issueNumber}`, fetcher });
    return jsonResponse({ accepted: true, handled: "issue_prioritized" }, 202);
  }
  if (control.kind === "hold" || control.kind === "release") {
    const hold = control.kind === "hold";
    await upsertPullRequestHold(database, maintainerId, repository.id, control.pullRequestNumber, hold);
    await upsertAgentMemory(database, maintainerId, repository.id, {
      memoryKind: "pull_request_control",
      content: `Pull request #${control.pullRequestNumber} ${hold ? "was placed on hold" : "had its hold released"} by the maintainer.`,
      source: "telegram",
      sourceRef: `hold:${repository.full_name}#${control.pullRequestNumber}`
    });
    await sendTelegramMessage({
      token,
      chatId,
      text: `${hold ? "PR held" : "PR hold released"} - ${repository.full_name} #${control.pullRequestNumber}`,
      replyMarkup: hold
        ? { inline_keyboard: [[{ text: "Release hold", callback_data: `mk:control:release:${repository.id}:${control.pullRequestNumber}` }]] }
        : undefined,
      fetcher
    });
    return jsonResponse({ accepted: true, handled: hold ? "pull_request_held" : "pull_request_hold_released" }, 202);
  }

  const event = await findPullRequestEventByNumber(database, maintainerId, repository.id, control.pullRequestNumber);
  const prControl = await findPullRequestControl(database, maintainerId, repository.id, control.pullRequestNumber);
  const issueControl = event?.linked_issue_number === null || event?.linked_issue_number === undefined
    ? null
    : await findIssueControl(database, maintainerId, repository.id, event.linked_issue_number);
  await sendTelegramMessage({
    token,
    chatId,
    text: formatControlStatus(
      repository.full_name,
      control.pullRequestNumber,
      event,
      prControl?.hold === 1,
      issueControl?.priority === 1
    ),
    fetcher
  });
  return jsonResponse({ accepted: true, handled: "pull_request_status_shown" }, 202);
}

async function handleMaintainerControlCallback({
  data,
  database,
  maintainerId,
  chatId,
  token,
  fetcher
}: {
  data: string;
  database: D1Database;
  maintainerId: number;
  chatId: number;
  token: string;
  fetcher?: typeof fetch;
}): Promise<string | null> {
  const match = /^mk:control:release:([1-9][0-9]*):([1-9][0-9]*)$/.exec(data);
  if (match === null) return null;
  const repository = await findRepositoryById(database, maintainerId, Number(match[1]));
  if (repository === null || repository.active !== 1) return "control_repository_not_connected";
  const prNumber = Number(match[2]);
  await upsertPullRequestHold(database, maintainerId, repository.id, prNumber, false);
  await upsertAgentMemory(database, maintainerId, repository.id, {
    memoryKind: "pull_request_control",
    content: `Pull request #${prNumber} had its hold released by the maintainer.`,
    source: "telegram",
    sourceRef: `hold:${repository.full_name}#${prNumber}`
  });
  await sendTelegramMessage({ token, chatId, text: `PR hold released - ${repository.full_name} #${prNumber}`, fetcher });
  return "pull_request_hold_released";
}

async function resolveControlRepository(
  database: D1Database,
  maintainerId: number,
  reference: string | null
): Promise<RepositoryRow | "repository_required" | "not_connected"> {
  if (reference !== null) {
    const repository = await findRepositoryByFullName(database, maintainerId, reference);
    return repository !== null && repository.active === 1 ? repository : "not_connected";
  }
  const repositories = await listActiveRepositories(database, maintainerId);
  return repositories.length === 1 ? repositories[0] : repositories.length === 0 ? "not_connected" : "repository_required";
}

function formatControlStatus(
  fullName: string,
  prNumber: number,
  event: import("../db/operations.ts").PullRequestEventRow | null,
  held: boolean,
  prioritized: boolean
): string {
  if (event === null) return `Status - ${fullName} #${prNumber}\nNo review state recorded yet.\nHold: ${held ? "on" : "off"}`;
  return [
    `Status - ${fullName} #${prNumber}`,
    `Issue: ${event.linked_issue_number === null ? "none" : `#${event.linked_issue_number}`}`,
    `State: ${event.status}`,
    `CI: ${event.ci_status ?? "unknown"}`,
    `Review: ${event.review_summary ?? "none"}`,
    `Priority: ${prioritized ? "high" : "normal"}`,
    `Hold: ${held ? "on" : "off"}`
  ].join("\n");
}

async function resolveAssignmentRepository(
  database: D1Database,
  maintainerId: number,
  repositoryReference: string | null
): Promise<RepositoryRow | "repository_required" | "not_connected"> {
  if (repositoryReference !== null) {
    const repository = await findRepositoryByFullName(
      database,
      maintainerId,
      repositoryReference
    );
    return repository !== null && repository.active === 1 ? repository : "not_connected";
  }

  const repositories = await listActiveRepositories(database, maintainerId);

  if (repositories.length === 1) {
    return repositories[0];
  }

  return repositories.length === 0 ? "not_connected" : "repository_required";
}

async function handleUnclaimedTelegramUser({
  command,
  database,
  fetcher,
  now,
  senderId,
  token,
  username,
  chatId
}: {
  command: TelegramCommand | null;
  database: D1Database;
  fetcher?: typeof fetch;
  now: Date;
  senderId: number;
  token: string;
  username: string;
  chatId: number;
}): Promise<Response> {
  const inviteToken = getInviteToken(command);

  if (inviteToken === null) {
    return jsonResponse({ accepted: true, ignored: "uninvited_user" }, 200);
  }

  const claimed = await claimMaintainerInvite(database, inviteToken, senderId, now);

  if (claimed === null) {
    return jsonResponse({ accepted: true, ignored: "invalid_or_expired_invite" }, 200);
  }

  await sendTelegramMessage({
    token,
    chatId,
    text: `Connected to ${username}. Use /connect to link a GitHub installation. Use /ai to configure an AI provider.`,
    fetcher
  });
  return jsonResponse({ accepted: true, handled: "invite_claimed" }, 202);
}

function getInviteToken(command: TelegramCommand | null): string | null {
  if (command?.name !== "start" || command.argument === null) {
    return null;
  }

  const token = command.argument.startsWith(INVITE_PREFIX)
    ? command.argument.slice(INVITE_PREFIX.length)
    : null;
  return token !== null && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

function parseCommand(text: string | null): TelegramCommand | null {
  if (text === null) {
    return null;
  }

  const match = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]{1,32})?(?:\s+([\s\S]*))?$/.exec(
    text.trim()
  );

  if (match === null) {
    return null;
  }

  return {
    name: match[1].toLowerCase(),
    argument: match[2]?.trim() || null
  };
}

function isStopBatchRequest(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/g, "");
  return /^(?:\/stop(?:@[a-z0-9_]{1,32})?|(?:alright )?(?:thats enough|that is enough|enough|stop|stop now|you can stop|you can stop now|cancel(?: the)? batch|stop (?:the )?(?:batch|rev\w*|processing)(?:\s+(?:the\s+)?(?:prs?|pull requests?))?(?:\s+(?:in|on)\s+[a-z0-9 ._/-]+)?(?: now)?))$/.test(normalized);
}

function hasValidSecret(actual: string | null, expected: string): boolean {
  if (actual === null || expected.length === 0) {
    return false;
  }

  const actualDigest = createHash("sha256").update(actual).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();

  return timingSafeEqual(actualDigest, expectedDigest);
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
  callbackData: string | null;
  callbackQueryId: string | null;
  chatId: number | null;
  chatType: string | null;
  messageId: number | null;
  messageType: string | null;
  senderId: number | null;
  text: string | null;
  replyToText: string | null;
  entities: unknown;
  groupTitle: string | null;
  groupUsername: string | null;
  membershipStatus: string | null;
  updateId: number | null;
} {
  const callbackQuery = isRecord(update.callback_query) ? update.callback_query : null;
  const callbackMessage = isRecord(callbackQuery?.message) ? callbackQuery.message : null;
   const message = callbackMessage ?? (isRecord(update.message) ? update.message : null);
   const membership = isRecord(update.my_chat_member) ? update.my_chat_member : null;
   const membershipChat = isRecord(membership?.chat) ? membership.chat : null;
   const membershipFrom = isRecord(membership?.from) ? membership.from : null;
   const from = isRecord(callbackQuery?.from)
    ? callbackQuery.from
    : isRecord(message?.from)
      ? message.from
        : membershipFrom;
  const chat = isRecord(message?.chat) ? message.chat : membershipChat ?? null;
  const newChatMember = isRecord(membership?.new_chat_member) ? membership.new_chat_member : null;
  const repliedMessage = isRecord(message?.reply_to_message) ? message.reply_to_message : null;

  return {
    callbackData: typeof callbackQuery?.data === "string" ? callbackQuery.data : null,
    callbackQueryId: typeof callbackQuery?.id === "string" ? callbackQuery.id : null,
    chatId: typeof chat?.id === "number" && Number.isSafeInteger(chat.id) ? chat.id : null,
    chatType: typeof chat?.type === "string" ? chat.type : null,
    messageId:
      typeof message?.message_id === "number" && Number.isSafeInteger(message.message_id)
        ? message.message_id
        : null,
    messageType: callbackQuery !== null
      ? "callback_query"
      : message === null
        ? null
        : typeof message.text === "string"
          ? "text"
          : "message",
    senderId: typeof from?.id === "number" && Number.isSafeInteger(from.id) ? from.id : null,
    text: typeof message?.text === "string" ? message.text : null,
    replyToText: typeof repliedMessage?.text === "string" ? repliedMessage.text : null,
    entities: Array.isArray(message?.entities) ? message.entities : null,
    groupTitle: typeof chat?.title === "string" ? chat.title : null,
    groupUsername: typeof chat?.username === "string" ? chat.username : null,
    membershipStatus: typeof newChatMember?.status === "string" ? newChatMember.status : null,
    updateId:
      typeof update.update_id === "number" && Number.isSafeInteger(update.update_id)
        ? update.update_id
        : null
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createGroupTelegramFetcher({ fetcher = fetch, token, chatId, waitUntil }: { fetcher?: typeof fetch; token: string; chatId: number | null; waitUntil: (promise: Promise<void>) => void }): typeof fetch {
  return async (input, init) => {
    const response = await fetcher(input, init);
    const pathname = new URL(input instanceof Request ? input.url : input).pathname;
    if (chatId !== null && pathname.endsWith("/sendMessage") && response.ok) {
      let requestBody: { chat_id?: unknown } | null = null;
      if (typeof init?.body === "string") {
        try { requestBody = JSON.parse(init.body) as { chat_id?: unknown }; } catch { return response; }
      }
      if (requestBody?.chat_id !== chatId && String(requestBody?.chat_id) !== String(chatId)) return response;
      const payload = await response.clone().json().catch(() => null) as { result?: { message_id?: unknown } } | null;
      const messageId = payload?.result?.message_id;
      if (typeof messageId === "number" && Number.isSafeInteger(messageId)) {
        waitUntil(new Promise<void>((resolve) => {
          setTimeout(() => {
            void deleteTelegramMessage({ token, chatId, messageId, fetcher }).catch(() => undefined).finally(resolve);
          }, 60_000);
        }));
      }
    }
    return response;
  };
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

interface TelegramCommand {
  name: string;
  argument: string | null;
}

async function syncTelegramWebhook(request: Request, env: TelegramWebhookEnv, fetcher?: typeof fetch): Promise<void> {
  try {
    await setTelegramWebhook({
      token: env.TELEGRAM_BOT_TOKEN,
      url: `${new URL(request.url).origin}/webhooks/telegram`,
      secretToken: env.TELEGRAM_WEBHOOK_SECRET,
      fetcher
    });
  } catch {
    // The current update remains valid even if Telegram rejects a configuration refresh.
  }
}
