PRAGMA foreign_keys = ON;

CREATE TABLE telegram_groups (
  telegram_chat_id INTEGER PRIMARY KEY,
  title TEXT,
  username TEXT,
  chat_type TEXT NOT NULL CHECK (chat_type IN ('group', 'supergroup')),
  maintainer_id INTEGER,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE SET NULL
);

CREATE INDEX telegram_groups_maintainer_idx
  ON telegram_groups (maintainer_id, active, updated_at);

ALTER TABLE telegram_group_reviews ADD COLUMN group_title TEXT;
