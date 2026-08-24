PRAGMA foreign_keys = ON;

CREATE TABLE telegram_updates (
  update_id INTEGER PRIMARY KEY,
  received_at TEXT NOT NULL
);

CREATE INDEX telegram_updates_received_idx
  ON telegram_updates (received_at);

CREATE TABLE telegram_batch_controls (
  maintainer_id INTEGER PRIMARY KEY,
  cancel_after_ms INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE
);
