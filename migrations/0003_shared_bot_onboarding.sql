PRAGMA foreign_keys = ON;

CREATE TABLE github_installations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintainer_id INTEGER NOT NULL,
  github_installation_id INTEGER NOT NULL UNIQUE,
  github_account_id INTEGER,
  github_account_login TEXT COLLATE NOCASE,
  github_account_type TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE
);

CREATE INDEX github_installations_maintainer_idx
  ON github_installations (maintainer_id, active);

CREATE INDEX github_installations_account_idx
  ON github_installations (github_account_login);

CREATE TABLE maintainer_invites (
  token_hash TEXT PRIMARY KEY,
  created_by_maintainer_id INTEGER NOT NULL,
  claimed_by_maintainer_id INTEGER,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (created_by_maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (claimed_by_maintainer_id) REFERENCES maintainers(id) ON DELETE SET NULL,
  CHECK (
    (claimed_by_maintainer_id IS NULL AND claimed_at IS NULL)
    OR
    (claimed_by_maintainer_id IS NOT NULL AND claimed_at IS NOT NULL)
  )
);

CREATE INDEX maintainer_invites_expiry_idx
  ON maintainer_invites (expires_at, claimed_at);

CREATE TABLE github_connection_states (
  state_hash TEXT PRIMARY KEY,
  maintainer_id INTEGER NOT NULL,
  github_installation_id INTEGER,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (github_installation_id)
    REFERENCES github_installations(github_installation_id)
    ON DELETE SET NULL,
  CHECK (
    (github_installation_id IS NULL AND consumed_at IS NULL)
    OR
    (github_installation_id IS NOT NULL AND consumed_at IS NOT NULL)
  )
);

CREATE INDEX github_connection_states_expiry_idx
  ON github_connection_states (maintainer_id, expires_at, consumed_at);

CREATE TRIGGER github_connection_states_tenant_insert
BEFORE INSERT ON github_connection_states
FOR EACH ROW
WHEN NEW.github_installation_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM github_installations
    WHERE github_installation_id = NEW.github_installation_id
      AND maintainer_id = NEW.maintainer_id
  )
BEGIN
  SELECT RAISE(ABORT, 'github connection state tenant mismatch');
END;

CREATE TRIGGER github_connection_states_tenant_update
BEFORE UPDATE OF maintainer_id, github_installation_id ON github_connection_states
FOR EACH ROW
WHEN NEW.github_installation_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM github_installations
    WHERE github_installation_id = NEW.github_installation_id
      AND maintainer_id = NEW.maintainer_id
  )
BEGIN
  SELECT RAISE(ABORT, 'github connection state tenant mismatch');
END;

CREATE TRIGGER github_installations_owner_update
BEFORE UPDATE OF maintainer_id ON github_installations
FOR EACH ROW
WHEN OLD.maintainer_id <> NEW.maintainer_id
BEGIN
  SELECT RAISE(ABORT, 'github installation ownership is immutable');
END;

CREATE TRIGGER repos_installation_tenant_insert
BEFORE INSERT ON repos
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM github_installations
  WHERE github_installation_id = NEW.github_installation_id
    AND maintainer_id = NEW.maintainer_id
    AND active = 1
)
BEGIN
  SELECT RAISE(ABORT, 'repos installation tenant mismatch');
END;

CREATE TRIGGER repos_installation_tenant_update
BEFORE UPDATE OF maintainer_id, github_installation_id ON repos
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM github_installations
  WHERE github_installation_id = NEW.github_installation_id
    AND maintainer_id = NEW.maintainer_id
    AND active = 1
)
BEGIN
  SELECT RAISE(ABORT, 'repos installation tenant mismatch');
END;

CREATE TRIGGER github_installations_deactivate_with_repos
BEFORE UPDATE OF active ON github_installations
FOR EACH ROW
WHEN OLD.active = 1
  AND NEW.active = 0
  AND EXISTS (
    SELECT 1
    FROM repos
    WHERE github_installation_id = OLD.github_installation_id
      AND active = 1
  )
BEGIN
  SELECT RAISE(ABORT, 'github installation has active repositories');
END;

INSERT OR IGNORE INTO github_installations (
  maintainer_id,
  github_installation_id,
  github_account_login
)
SELECT id, 154187830, 'K1NGD4VID'
FROM maintainers
WHERE telegram_user_id = 6276900263;

INSERT OR IGNORE INTO github_installations (
  maintainer_id,
  github_installation_id,
  github_account_login
)
SELECT id, 148123348, 'TrusTrove'
FROM maintainers
WHERE telegram_user_id = 6276900263;
