PRAGMA foreign_keys = ON;

ALTER TABLE telegram_input_sessions RENAME TO telegram_input_sessions_legacy;

CREATE TABLE telegram_input_sessions (
  maintainer_id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  input_kind TEXT NOT NULL CHECK (input_kind IN ('repository_guidance', 'remote_mcp_url')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
);

INSERT INTO telegram_input_sessions (
  maintainer_id,
  repo_id,
  input_kind,
  created_at,
  updated_at
)
SELECT
  maintainer_id,
  repo_id,
  input_kind,
  created_at,
  updated_at
FROM telegram_input_sessions_legacy;

DROP TABLE telegram_input_sessions_legacy;

CREATE INDEX telegram_input_sessions_repo_idx
  ON telegram_input_sessions (repo_id);
