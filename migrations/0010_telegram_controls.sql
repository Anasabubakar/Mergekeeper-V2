PRAGMA foreign_keys = ON;

CREATE TABLE issue_controls (
  maintainer_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  issue_number INTEGER NOT NULL,
  scope_note TEXT,
  priority INTEGER NOT NULL DEFAULT 0 CHECK (priority IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (repo_id, issue_number),
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
);

CREATE TABLE pull_request_controls (
  maintainer_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  pr_number INTEGER NOT NULL,
  hold INTEGER NOT NULL DEFAULT 0 CHECK (hold IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (repo_id, pr_number),
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
);

CREATE INDEX issue_controls_lookup_idx
  ON issue_controls (maintainer_id, repo_id, issue_number);

CREATE INDEX pull_request_controls_lookup_idx
  ON pull_request_controls (maintainer_id, repo_id, pr_number);

CREATE TRIGGER issue_controls_tenant_insert
BEFORE INSERT ON issue_controls
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'issue_controls tenant mismatch');
END;

CREATE TRIGGER issue_controls_tenant_update
BEFORE UPDATE OF maintainer_id, repo_id ON issue_controls
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'issue_controls tenant mismatch');
END;

CREATE TRIGGER pull_request_controls_tenant_insert
BEFORE INSERT ON pull_request_controls
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'pull_request_controls tenant mismatch');
END;

CREATE TRIGGER pull_request_controls_tenant_update
BEFORE UPDATE OF maintainer_id, repo_id ON pull_request_controls
WHEN NOT EXISTS (
  SELECT 1 FROM repos WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'pull_request_controls tenant mismatch');
END;
