PRAGMA foreign_keys = ON;

DROP INDEX IF EXISTS ai_provider_setup_sessions_expiry_idx;

ALTER TABLE ai_provider_setup_sessions RENAME TO ai_provider_setup_sessions_legacy;

CREATE TABLE ai_provider_setup_sessions (
  maintainer_id INTEGER PRIMARY KEY,
  stage TEXT NOT NULL CHECK (stage IN ('base_url', 'model', 'api_key')),
  base_url TEXT,
  model TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  CHECK (
    (stage = 'base_url' AND base_url IS NULL AND model IS NULL) OR
    (stage = 'model' AND base_url IS NOT NULL AND model IS NULL) OR
    (stage = 'api_key' AND base_url IS NOT NULL AND model IS NOT NULL)
  )
);

INSERT INTO ai_provider_setup_sessions (
  maintainer_id,
  stage,
  base_url,
  model,
  expires_at,
  created_at,
  updated_at
)
SELECT
  maintainer_id,
  'api_key',
  base_url,
  model,
  expires_at,
  created_at,
  updated_at
FROM ai_provider_setup_sessions_legacy;

DROP TABLE ai_provider_setup_sessions_legacy;

CREATE INDEX ai_provider_setup_sessions_expiry_idx
  ON ai_provider_setup_sessions (expires_at);
