import { handleGitHubWebhook } from "./github/webhook.ts";
import { handleGitHubSetup } from "./github/setup.ts";
import { handleTelegramWebhook } from "./telegram/webhook.ts";
import { getRepositoryAgentStubByName } from "./agents/repository-agent-client.ts";
import { loadAiProviderConfig } from "./db/ai-provider.ts";

export { RepositoryAgent } from "./agents/repository-agent.ts";
export type { RepositoryAgentConfig } from "./agents/repository-agent-config.ts";
export { GitHubMcpAgent } from "./mcp/github-agent.ts";
export { TelegramMcpAgent } from "./mcp/telegram-agent.ts";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
} as const;

const PROVIDER_DIAGNOSTIC_PATH = "/__diagnostic/provider-shape-7f3c9a1e";

export default {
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
      return handleTelegramWebhook(request, env);
    }

    if (request.method === "GET" && url.pathname === PROVIDER_DIAGNOSTIC_PATH) {
      return diagnoseConfiguredProvider(env);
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

async function diagnoseConfiguredProvider(env: Env): Promise<Response> {
  try {
    const provider = await loadAiProviderConfig(env.DB, 1, env.AI_CONFIG_ENCRYPTION_KEY);
    if (provider === null) {
      return Response.json({ error: "provider_not_configured" }, { status: 404, headers: JSON_HEADERS });
    }

    const response = await fetch(new URL("/v1/chat/completions", provider.baseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${provider.apiKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: provider.model,
        messages: [{ role: "user", content: "Say hello in one sentence." }],
        temperature: 0.7
      }),
      signal: AbortSignal.timeout(20_000)
    });
    const raw = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return Response.json({
        status: response.status,
        contentType: response.headers.get("content-type"),
        bodyType: "non_json",
        bodyLength: raw.length
      }, { headers: JSON_HEADERS });
    }
    return Response.json({
      status: response.status,
      contentType: response.headers.get("content-type"),
      shape: describeProviderResponse(parsed)
    }, { headers: JSON_HEADERS });
  } catch (error) {
    return Response.json({
      error: error instanceof Error ? error.name : "unknown_error",
      message: error instanceof Error ? error.message : "unknown error"
    }, { status: 502, headers: JSON_HEADERS });
  }
}

function describeProviderResponse(value: unknown, depth = 0): unknown {
  if (depth >= 4) return Array.isArray(value) ? `array(${value.length})` : typeof value;
  if (typeof value === "string") return { type: "string", length: value.length };
  if (value === null || typeof value !== "object") return typeof value;
  if (Array.isArray(value)) {
    return {
      type: "array",
      length: value.length,
      first: value.length === 0 ? null : describeProviderResponse(value[0], depth + 1)
    };
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, describeProviderResponse(child, depth + 1)])
  );
}
