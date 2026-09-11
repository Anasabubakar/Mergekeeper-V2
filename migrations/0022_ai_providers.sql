PRAGMA foreign_keys = ON;

-- Replaces the single ai_* columns on maintainers with an ordered list of providers per
-- maintainer, so a review can fall back to the next provider when one is rate-limited,
-- times out, or is offline instead of failing outright. Priority 1 is the primary provider.
CREATE TABLE ai_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintainer_id INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  label TEXT,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  response_format TEXT NOT NULL DEFAULT 'openai_chat'
    CHECK (response_format IN ('openai_chat', 'anthropic_messages')),
  provider_template TEXT,
  api_key_ciphertext TEXT NOT NULL,
  api_key_nonce TEXT NOT NULL,
  api_key_version INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  UNIQUE (maintainer_id, priority)
);

CREATE INDEX ai_providers_maintainer_idx
  ON ai_providers (maintainer_id, enabled, priority);

CREATE TRIGGER ai_providers_tenant_insert
BEFORE INSERT ON ai_providers
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM maintainers WHERE id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'ai_providers tenant mismatch');
END;

-- Backfill any existing single-provider configuration as each maintainer's priority-1
-- (primary) provider.
INSERT INTO ai_providers (
  maintainer_id, priority, base_url, model, response_format, provider_template,
  api_key_ciphertext, api_key_nonce, api_key_version
)
SELECT
  id,
  1,
  ai_base_url,
  ai_model,
  COALESCE(ai_response_format, 'openai_chat'),
  ai_provider_template,
  ai_api_key_ciphertext,
  ai_api_key_nonce,
  ai_api_key_version
FROM maintainers
WHERE ai_base_url IS NOT NULL
  AND ai_model IS NOT NULL
  AND ai_api_key_ciphertext IS NOT NULL
  AND ai_api_key_nonce IS NOT NULL
  AND ai_api_key_version IS NOT NULL;

-- Distinguishes "replace my one provider" (legacy wizard behavior) from "add another
-- provider to my fallback list" in the Telegram /ai setup flow.
ALTER TABLE ai_provider_setup_sessions ADD COLUMN intent TEXT NOT NULL DEFAULT 'replace_primary'
  CHECK (intent IN ('replace_primary', 'add'));
