PRAGMA foreign_keys = ON;

CREATE TABLE maintainers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  allowlisted_email TEXT UNIQUE COLLATE NOCASE,
  ai_base_url TEXT,
  ai_model TEXT,
  ai_api_key_ciphertext TEXT,
  ai_api_key_nonce TEXT,
  ai_api_key_version INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (
    (ai_api_key_ciphertext IS NULL AND ai_api_key_nonce IS NULL AND ai_api_key_version IS NULL)
    OR
    (ai_api_key_ciphertext IS NOT NULL AND ai_api_key_nonce IS NOT NULL AND ai_api_key_version IS NOT NULL)
  )
);

CREATE TABLE repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintainer_id INTEGER NOT NULL,
  github_repository_id INTEGER NOT NULL,
  github_installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL COLLATE NOCASE,
  name TEXT NOT NULL COLLATE NOCASE,
  full_name TEXT NOT NULL COLLATE NOCASE,
  merge_permission INTEGER NOT NULL DEFAULT 0 CHECK (merge_permission IN (0, 1)),
  review_strictness TEXT,
  custom_guidance TEXT,
  connected_mcp_json TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  UNIQUE (maintainer_id, github_repository_id),
  UNIQUE (maintainer_id, full_name)
);

CREATE TABLE issues_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintainer_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  github_issue_id INTEGER,
  issue_number INTEGER NOT NULL,
  assignee_handle TEXT NOT NULL COLLATE NOCASE,
  assignee_github_id INTEGER,
  source TEXT NOT NULL CHECK (source = 'telegram'),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE,
  UNIQUE (repo_id, issue_number)
);

CREATE TABLE pr_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintainer_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  github_pull_request_id INTEGER NOT NULL,
  pr_number INTEGER NOT NULL,
  linked_issue_id INTEGER,
  linked_issue_number INTEGER,
  opener_handle TEXT NOT NULL COLLATE NOCASE,
  opener_github_id INTEGER,
  status TEXT NOT NULL,
  ci_status TEXT,
  scope_check_result TEXT,
  review_summary TEXT,
  assignment_status TEXT,
  last_reviewed_head_sha TEXT,
  last_delivery_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE,
  UNIQUE (repo_id, github_pull_request_id),
  UNIQUE (repo_id, pr_number)
);

CREATE TABLE agent_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintainer_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  memory_kind TEXT NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  source_ref TEXT,
  embedding_ref TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (maintainer_id) REFERENCES maintainers(id) ON DELETE CASCADE,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
);

CREATE INDEX repos_installation_idx
  ON repos (github_installation_id, active);

CREATE INDEX issues_assignments_lookup_idx
  ON issues_assignments (maintainer_id, repo_id, issue_number);

CREATE INDEX pr_events_status_idx
  ON pr_events (maintainer_id, repo_id, status, updated_at);

CREATE INDEX agent_memory_repo_kind_idx
  ON agent_memory (maintainer_id, repo_id, memory_kind, updated_at);

INSERT INTO maintainers (telegram_user_id)
VALUES (6276900263)
ON CONFLICT (telegram_user_id) DO NOTHING;
