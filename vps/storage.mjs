import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { usesOssPolicy } from "../src/review/oss-policy.ts";

export function openStorage(path, telegramId, projects) {
  const id = Number(telegramId);
  if (!Number.isSafeInteger(id) || id < 1 || id === 6276900263) throw Error("Set your own Telegram user ID");
  const allowed = new Set(projects.toLowerCase().split(",").map(x => x.trim()));
  for (const slug of allowed) {
    if (!usesOssPolicy(slug.split("/")[0]) || !/^[\w-]+\/[\w.-]+$/.test(slug)) throw Error("Invalid OSS_REPOS entry");
  }
  const sql = new DatabaseSync(path);
  function transaction(fn) {
    sql.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      sql.exec("COMMIT");
      return value;
    } catch (error) {
      sql.exec("ROLLBACK");
      throw error;
    }
  }
  try {
    sql.exec(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS vps_migrations (name TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS vps_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expiry INTEGER);
      CREATE TABLE IF NOT EXISTS vps_projects (name TEXT PRIMARY KEY COLLATE NOCASE);`);
    transaction(() => {
      const dir = new URL("../migrations/", import.meta.url);
      for (const file of readdirSync(dir).filter(f => /^\d+_.*\.sql$/.test(f)).sort()) {
        if (sql.prepare("SELECT 1 FROM vps_migrations WHERE name=?").get(file)) continue;
        let source = readFileSync(new URL(file, dir), "utf8");
        // The original migrations end with production accounts belonging to upstream.
        if (file === "0001_initial_schema.sql") source = source.split("INSERT INTO maintainers (telegram_user_id)")[0];
        if (file === "0003_shared_bot_onboarding.sql") source = source.split("INSERT OR IGNORE INTO github_installations")[0];
        sql.exec(source);
        sql.prepare("INSERT INTO vps_migrations VALUES (?)").run(file);
      }
      if (sql.prepare("SELECT 1 FROM maintainers WHERE telegram_user_id <> ?").get(id)) {
        throw Error("Unexpected maintainer. Use a fresh dedicated database.");
      }
      sql.prepare("INSERT OR IGNORE INTO maintainers (telegram_user_id) VALUES (?)").run(id);
      sql.exec("DELETE FROM vps_projects");
      for (const project of allowed) sql.prepare("INSERT INTO vps_projects VALUES (?)").run(project);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS vps_insert AFTER INSERT ON repos BEGIN
          UPDATE repos SET merge_permission=0, dependency_bot_auto=0, review_strictness='strict',
            active=EXISTS(SELECT 1 FROM vps_projects WHERE name=NEW.full_name) WHERE id=NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS vps_update AFTER UPDATE ON repos
        WHEN NEW.merge_permission<>0 OR NEW.dependency_bot_auto<>0 OR NEW.review_strictness IS NOT 'strict'
          OR (NEW.active=1 AND NOT EXISTS(SELECT 1 FROM vps_projects WHERE name=NEW.full_name))
        BEGIN
          UPDATE repos SET merge_permission=0, dependency_bot_auto=0, review_strictness='strict',
            active=NEW.active AND EXISTS(SELECT 1 FROM vps_projects WHERE name=NEW.full_name) WHERE id=NEW.id;
        END;
        UPDATE repos SET merge_permission=0;
      `);
    });
  } catch (error) {
    sql.close();
    throw error;
  }

  function prepare(query, params = []) {
    const statement = sql.prepare(query);
    const execute = () => {
      if (statement.columns().length) {
        const results = statement.all(...params);
        return { success: true, results, meta: { changes: 0 } };
      }
      const result = statement.run(...params);
      return { success: true, results: [], meta: { changes: result.changes, last_row_id: result.lastInsertRowid } };
    };
    return {
      bind: (...values) => prepare(query, values),
      first: async () => statement.get(...params) ?? null,
      all: async () => execute(), run: async () => execute(), execute
    };
  }
  const DB = { prepare, batch: async statements => transaction(() => statements.map(s => s.execute())) };
  const KV = {
    async get(key) {
      return sql.prepare("SELECT value FROM vps_cache WHERE key=? AND (expiry IS NULL OR expiry>unixepoch())").get(key)?.value ?? null;
    },
    async put(key, value, { expirationTtl } = {}) {
      sql.prepare("INSERT OR REPLACE INTO vps_cache VALUES (?, ?, unixepoch()+?)").run(key, value, expirationTtl ?? null);
    },
    async delete(key) { sql.prepare("DELETE FROM vps_cache WHERE key=?").run(key); }
  };
  return { DB, KV, allowed, purge: () => sql.exec("DELETE FROM vps_cache WHERE expiry<=unixepoch()"), close: () => sql.close() };
}
