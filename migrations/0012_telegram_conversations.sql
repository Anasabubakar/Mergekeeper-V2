PRAGMA foreign_keys = ON;

CREATE TABLE telegram_conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintainer_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE
);

CREATE INDEX telegram_conversations_lookup_idx
  ON telegram_conversations (maintainer_id, created_at, id);
