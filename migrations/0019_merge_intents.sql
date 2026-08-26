PRAGMA foreign_keys = ON;

CREATE TABLE merge_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintainer_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  pr_number INTEGER NOT NULL,
  github_pull_request_id INTEGER,
  review_override INTEGER NOT NULL DEFAULT 0 CHECK (review_override IN (0, 1)),
  merge_method TEXT CHECK (merge_method IN ('squash', 'merge')),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'merged', 'failed', 'cancelled', 'expired')),
  waiting_on TEXT NOT NULL DEFAULT 'ci' CHECK (waiting_on IN ('ci', 'branch_update')),
  attempts INTEGER NOT NULL DEFAULT 0,
  branch_updates INTEGER NOT NULL DEFAULT 0,
  last_head_sha TEXT,
  last_error TEXT,
  chat_id INTEGER NOT NULL,
  batch_started_at_ms INTEGER NOT NULL DEFAULT 0,
  requested_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (repo_id, pr_number),
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
);

CREATE INDEX merge_intents_pending_idx
  ON merge_intents (repo_id, state, pr_number);

CREATE INDEX merge_intents_head_sha_idx
  ON merge_intents (repo_id, state, last_head_sha);

CREATE TABLE telegram_notifications (
  maintainer_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  pr_number INTEGER NOT NULL,
  marker TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (repo_id, pr_number, marker),
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
);

CREATE TRIGGER merge_intents_tenant_insert
BEFORE INSERT ON merge_intents
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'merge_intents tenant mismatch');
END;

CREATE TRIGGER merge_intents_tenant_update
BEFORE UPDATE OF maintainer_id, repo_id ON merge_intents
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'merge_intents tenant mismatch');
END;

CREATE TRIGGER telegram_notifications_tenant_insert
BEFORE INSERT ON telegram_notifications
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'telegram_notifications tenant mismatch');
END;

CREATE TRIGGER telegram_notifications_tenant_update
BEFORE UPDATE OF maintainer_id, repo_id ON telegram_notifications
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'telegram_notifications tenant mismatch');
END;

ALTER TABLE repos
ADD COLUMN dependency_bot_auto INTEGER NOT NULL DEFAULT 0
CHECK (dependency_bot_auto IN (0, 1));
