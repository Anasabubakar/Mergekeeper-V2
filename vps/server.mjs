import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createPrivateKey } from "node:crypto";
import { handleGitHubWebhook } from "../src/github/webhook.ts";
import { handleGitHubSetup } from "../src/github/setup.ts";
import { handleTelegramWebhook } from "../src/telegram/webhook.ts";
import { setTelegramWebhook } from "../src/telegram/bot-api.ts";
import { pollForMissedPullRequestUpdates } from "../src/review/github-poll.ts";
import { reconcilePendingWork } from "../src/review/reconcile.ts";
import { openStorage } from "./storage.mjs";

export function createService(config, store) {
  const env = { ...config, DB: store.DB, KV: store.KV };
  const pending = new Set();
  function waitUntil(job) {
    pending.add(job);
    job.catch(() => console.error("Background operation failed")).finally(() => pending.delete(job));
  }

  async function route(req) {
    const url = new URL(req.url, config.PUBLIC_ORIGIN);
    if (url.origin !== config.PUBLIC_ORIGIN) return new Response(null, { status: 400 });
    if (req.method === "GET" && url.pathname === "/health") {
      await store.DB.prepare("SELECT 1 FROM vps_projects").first();
      await store.KV.get("health");
      return Response.json({ status: "ok" });
    }
    if (req.method === "GET" && url.pathname === "/github/setup") {
      return handleGitHubSetup(new Request(url), env);
    }
    const github = url.pathname === "/webhooks/github";
    if (req.method !== "POST" || (!github && url.pathname !== "/webhooks/telegram")) {
      return new Response(null, { status: 404 });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > (github ? 25 : 1) * 1024 * 1024) return new Response(null, { status: 413 });
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const request = new Request(url, { method: "POST", headers: req.headers, body });
    let payload;
    try { payload = JSON.parse(body.toString()); } catch { return new Response(null, { status: 400 }); }
    if (github) {
      const repo = payload?.repository;
      if (repo && (!store.allowed.has(String(repo.full_name).toLowerCase()) ||
          repo.private !== false || repo.archived || String(repo.owner?.login).toLowerCase() !== "anasabubakar")) {
        return new Response(null, { status: 204 });
      }
      return handleGitHubWebhook(request, env, { waitUntil });
    }
    const from = payload?.callback_query?.from ?? payload?.message?.from;
    const chat = payload?.callback_query?.message?.chat ?? payload?.message?.chat;
    if (String(from?.id) !== config.TELEGRAM_MAINTAINER_ID || chat?.type !== "private") {
      return new Response(null, { status: 204 });
    }
    if (/^\/(?:invite|mcp)\b/i.test(payload?.message?.text ?? "")) return new Response(null, { status: 204 });
    return handleTelegramWebhook(request, env, { waitUntil });
  }

  const server = createServer({ requestTimeout: 30000 }, async (req, res) => {
    try {
      const response = await route(req);
      const data = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, { ...Object.fromEntries(response.headers), "cache-control": "no-store" });
      res.end(data);
    } catch {
      console.error("Request processing failed");
      res.writeHead(500).end();
    }
  });
  function schedule(fn, minutes) {
    let running = false;
    return setInterval(() => {
      if (running) return;
      running = true;
      waitUntil(Promise.resolve().then(() => fn(env)).finally(() => { running = false; }));
    }, minutes * 60000);
  }
  const poll = () => pollForMissedPullRequestUpdates(env, {
    async allowRepository(fullName, token) {
      if (!store.allowed.has(fullName.toLowerCase())) return false;
      const response = await fetch("https://api.github.com/repos/" + fullName, {
        headers: { authorization: "Bearer " + token, "user-agent": "MergeKeeper-VPS" },
        redirect: "error", signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) return false;
      const repo = await response.json();
      return repo.private === false && !repo.archived && repo.full_name.toLowerCase() === fullName.toLowerCase();
    }
  });
  const timers = [schedule(poll, 15), schedule(reconcilePendingWork, 5), schedule(store.purge, 60)];
  return { server, async stop() {
    timers.forEach(clearInterval);
    await new Promise(resolve => server.close(resolve));
    while (pending.size) await Promise.allSettled([...pending]);
    store.close();
  }};
}

if (import.meta.main) {
  process.umask(0o077);
  const config = {};
  for (const name of ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_WEBHOOK_SECRET", "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_BOT_USERNAME", "TELEGRAM_WEBHOOK_SECRET", "TELEGRAM_MAINTAINER_ID", "AI_CONFIG_ENCRYPTION_KEY",
    "PUBLIC_ORIGIN", "OSS_REPOS"]) {
    if (!process.env[name]?.trim()) throw Error("Missing " + name);
    config[name] = process.env[name].trim();
  }
  const url = new URL(config.PUBLIC_ORIGIN);
  if (url.protocol !== "https:" || url.origin !== config.PUBLIC_ORIGIN) throw Error("Expected HTTPS origin without trailing slash");
  if (!/^\d+$/.test(config.GITHUB_APP_ID) || !/^[\w-]{43}$/.test(config.AI_CONFIG_ENCRYPTION_KEY) ||
    Buffer.from(config.AI_CONFIG_ENCRYPTION_KEY, "base64url").toString("base64url") !== config.AI_CONFIG_ENCRYPTION_KEY) throw Error("Invalid app ID or encryption key");
  if (config.GITHUB_WEBHOOK_SECRET === config.TELEGRAM_WEBHOOK_SECRET ||
    Math.min(config.GITHUB_WEBHOOK_SECRET.length, config.TELEGRAM_WEBHOOK_SECRET.length) < 32) throw Error("Use two independent webhook secrets");
  config.GITHUB_APP_PRIVATE_KEY = readFileSync(process.env.APP_KEY_FILE || "./app.pem", "utf8");
  createPrivateKey(config.GITHUB_APP_PRIVATE_KEY);
  const store = openStorage(process.env.DB_PATH || "./mergekeeper.sqlite", config.TELEGRAM_MAINTAINER_ID, config.OSS_REPOS);
  const service = createService(config, store);
  service.server.listen(Number(process.env.PORT || 8787), process.env.HOST || "127.0.0.1");
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => service.stop());
  if (process.env.REGISTER_TELEGRAM === "1") {
    setTelegramWebhook({ token: config.TELEGRAM_BOT_TOKEN, secretToken: config.TELEGRAM_WEBHOOK_SECRET,
      url: config.PUBLIC_ORIGIN + "/webhooks/telegram" }).catch(() => console.error("Telegram registration failed"));
  }
}
