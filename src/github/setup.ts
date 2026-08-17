import {
  synchronizeInstallationRepositories,
  type InstallationRepositoryInput
} from "../db/operations.ts";
import {
  completeGitHubConnection,
  findActiveGitHubConnectionState,
  findMaintainerById
} from "../db/onboarding.ts";
import { sendTelegramMessage } from "../telegram/bot-api.ts";
import { createGitHubInstallationToken, getGitHubInstallation } from "./app-auth.ts";
import { listGitHubInstallationRepositories } from "./repository-client.ts";

const JSON_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8"
} as const;

const TEXT_HEADERS = {
  "cache-control": "no-store",
  "content-type": "text/plain; charset=utf-8"
} as const;

type GitHubSetupEnv = Pick<
  Env,
  | "DB"
  | "GITHUB_APP_ID"
  | "GITHUB_APP_PRIVATE_KEY"
  | "TELEGRAM_BOT_TOKEN"
  | "TELEGRAM_BOT_USERNAME"
>;

export interface GitHubSetupDependencies {
  githubFetcher?: typeof fetch;
  now?: Date;
  telegramFetcher?: typeof fetch;
}

export async function handleGitHubSetup(
  request: Request,
  env: GitHubSetupEnv,
  dependencies: GitHubSetupDependencies = {}
): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET" });
  }

  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const installationId = parsePositiveInteger(url.searchParams.get("installation_id"));
  const setupAction = url.searchParams.get("setup_action");

  if (state === null || installationId === null || setupAction === null) {
    return jsonResponse({ error: "missing_setup_parameters" }, 400);
  }

  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) {
    return jsonResponse({ error: "invalid_setup_parameters" }, 400);
  }

  if (setupAction !== "install" && setupAction !== "update") {
    return jsonResponse({ error: "unsupported_setup_action" }, 400);
  }

  try {
    const activeState = await findActiveGitHubConnectionState(env.DB, state, dependencies.now);

    if (activeState === null) {
      return jsonResponse({ error: "invalid_or_expired_state" }, 400);
    }

    const verifiedInstallation = await getGitHubInstallation({
      appId: env.GITHUB_APP_ID,
      installationId,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
      fetcher: dependencies.githubFetcher,
      now: dependencies.now
    });
    const connection = await completeGitHubConnection(
      env.DB,
      state,
      {
        installationId: verifiedInstallation.id,
        accountId: verifiedInstallation.accountId,
        accountLogin: verifiedInstallation.accountLogin,
        accountType: verifiedInstallation.accountType
      },
      dependencies.now
    );

    if (connection === null) {
      return jsonResponse({ error: "invalid_or_expired_state" }, 400);
    }

    const maintainer = await findMaintainerById(env.DB, connection.maintainerId);

    if (maintainer === null) {
      console.error(
        JSON.stringify({
          event: "github_setup_maintainer_missing",
          installationId,
          maintainerId: connection.maintainerId
        })
      );
      return textResponse("GitHub connected, but MergeKeeper could not find the Telegram account.", 500);
    }

    const installationToken = await createGitHubInstallationToken({
      appId: env.GITHUB_APP_ID,
      installationId,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
      fetcher: dependencies.githubFetcher,
      now: dependencies.now
    });
    const repositories = await listGitHubInstallationRepositories({
      installationToken: installationToken.token,
      fetcher: dependencies.githubFetcher
    });
    await synchronizeInstallationRepositories(
      env.DB,
      connection.maintainerId,
      installationId,
      repositories.map((repository): InstallationRepositoryInput => ({
        repositoryId: repository.id,
        installationId,
        owner: repository.owner,
        name: repository.name,
        fullName: repository.fullName
      }))
    );

    try {
      await sendTelegramMessage({
        token: env.TELEGRAM_BOT_TOKEN,
        chatId: maintainer.telegram_user_id,
        text: `GitHub connected\nRepositories: ${repositories.length}\nReturn to @${env.TELEGRAM_BOT_USERNAME}.`,
        fetcher: dependencies.telegramFetcher
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "github_setup_telegram_notification_failed",
          installationId,
          maintainerId: connection.maintainerId,
          message: error instanceof Error ? error.message : "unknown_error"
        })
      );
    }

    return textResponse("GitHub connected. Return to Telegram to continue.", 200);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "github_setup_failed",
        installationId,
        setupAction,
        message: error instanceof Error ? error.message : "unknown_error"
      })
    );
    return jsonResponse({ error: "setup_failed" }, 500);
  }
}

function parsePositiveInteger(value: string | null): number | null {
  if (value === null || !/^[1-9][0-9]*$/.test(value)) {
    return null;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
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

function textResponse(body: string, status: number): Response {
  return new Response(body, { status, headers: TEXT_HEADERS });
}
