PRAGMA foreign_keys = ON;

CREATE TABLE telegram_input_sessions (
  maintainer_id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  input_kind TEXT NOT NULL CHECK (input_kind = 'repository_guidance'),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
);

CREATE INDEX telegram_input_sessions_repo_idx
  ON telegram_input_sessions (repo_id);
