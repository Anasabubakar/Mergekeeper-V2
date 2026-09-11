PRAGMA foreign_keys = ON;

-- Tracks which Telegram group (if any) asked MergeKeeper to review a given PR, so later
-- async outcomes (CI finishing, merge succeeding/failing/blocked, an escalation being
-- resolved) can be routed back to that group instead of only the maintainer's private DM.
CREATE TABLE pr_review_origins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintainer_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  pr_number INTEGER NOT NULL,
  telegram_chat_id INTEGER NOT NULL,
  telegram_chat_type TEXT NOT NULL CHECK (telegram_chat_type IN ('group', 'supergroup')),
  requested_by_telegram_user_id INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (repo_id, pr_number),
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
);

CREATE INDEX pr_review_origins_repo_idx
  ON pr_review_origins (repo_id, pr_number);

CREATE TRIGGER pr_review_origins_tenant_insert
BEFORE INSERT ON pr_review_origins
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'pr_review_origins tenant mismatch');
END;

CREATE TRIGGER pr_review_origins_tenant_update
BEFORE UPDATE OF maintainer_id, repo_id ON pr_review_origins
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'pr_review_origins tenant mismatch');
END;
