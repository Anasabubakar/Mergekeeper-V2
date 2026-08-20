PRAGMA foreign_keys = ON;

CREATE TABLE telegram_group_reviews (
  maintainer_id INTEGER NOT NULL,
  telegram_chat_id INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (maintainer_id, telegram_chat_id),
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE
);

CREATE INDEX telegram_group_reviews_chat_idx
  ON telegram_group_reviews (telegram_chat_id, enabled);
