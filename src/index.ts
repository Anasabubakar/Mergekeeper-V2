import { handleGitHubWebhook } from "./github/webhook.ts";
import { handleGitHubSetup } from "./github/setup.ts";
import { handleTelegramWebhook } from "./telegram/webhook.ts";
import { getRepositoryAgentStubByName } from "./agents/repository-agent-client.ts";
import { reconcilePendingWork } from "./review/reconcile.ts";

export { RepositoryAgent } from "./agents/repository-agent.ts";
export type { RepositoryAgentConfig } from "./agents/repository-agent-config.ts";
export { GitHubMcpAgent } from "./mcp/github-agent.ts";
export { TelegramMcpAgent } from "./mcp/telegram-agent.ts";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
} as const;


export default {
  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(
      reconcilePendingWork(env)
        .then((summary) => {
          if (summary.resumedIntents > 0 || summary.recheckedPullRequests > 0) {
            console.log(JSON.stringify({ log: "reconcile_completed", ...summary }));
          }
        })
        .catch((error: unknown) => {
          console.error(
            JSON.stringify({
              log: "reconcile_failed",
              message: error instanceof Error ? error.message : "unknown_error"
            })
          );
        })
    );
  },

  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    const mcpCallbackMatch = /^\/mcp\/oauth\/(repo-[a-f0-9]{24})$/.exec(url.pathname);
    if (mcpCallbackMatch !== null) {
      return getRepositoryAgentStubByName(env.REPOSITORY_AGENT, mcpCallbackMatch[1]).fetch(request);
    }

    if (url.pathname === "/webhooks/github") {
      return handleGitHubWebhook(request, env, {
        waitUntil: (promise) => ctx.waitUntil(promise)
      });
    }

    if (url.pathname === "/github/setup") {
      return handleGitHubSetup(request, env);
    }

    if (url.pathname === "/webhooks/telegram") {
      return handleTelegramWebhook(request, env, {
        waitUntil: (promise) => ctx.waitUntil(promise)
      });
    }


    if (request.method !== "GET" || url.pathname !== "/health") {
      return Response.json({ error: "not_found" }, { status: 404, headers: JSON_HEADERS });
    }

    try {
      const database = await env.DB.prepare("SELECT 1 AS ready").first<{ ready: number }>();
      await env.KV.get("mergekeeper:v2:health");

      if (database?.ready !== 1) {
        return Response.json(
          { name: "MergeKeeper", status: "degraded" },
          { status: 503, headers: JSON_HEADERS }
        );
      }

      return Response.json({ name: "MergeKeeper", status: "ok" }, { headers: JSON_HEADERS });
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "health_check_failed",
          message: error instanceof Error ? error.message : "unknown_error"
        })
      );

      return Response.json(
        { name: "MergeKeeper", status: "unavailable" },
        { status: 503, headers: JSON_HEADERS }
      );
    }
  }
} satisfies ExportedHandler<Env>;
