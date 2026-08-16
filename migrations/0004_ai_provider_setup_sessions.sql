PRAGMA foreign_keys = ON;

CREATE TABLE ai_provider_setup_sessions (
  maintainer_id INTEGER PRIMARY KEY,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE
);

CREATE INDEX ai_provider_setup_sessions_expiry_idx
  ON ai_provider_setup_sessions (expires_at);
