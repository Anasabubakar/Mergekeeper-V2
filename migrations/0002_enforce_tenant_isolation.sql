CREATE TRIGGER issues_assignments_tenant_insert
BEFORE INSERT ON issues_assignments
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM repos
  WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'issues_assignments tenant mismatch');
END;

CREATE TRIGGER issues_assignments_tenant_update
BEFORE UPDATE OF maintainer_id, repo_id ON issues_assignments
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM repos
  WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'issues_assignments tenant mismatch');
END;

CREATE TRIGGER pr_events_tenant_insert
BEFORE INSERT ON pr_events
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM repos
  WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'pr_events tenant mismatch');
END;

CREATE TRIGGER pr_events_tenant_update
BEFORE UPDATE OF maintainer_id, repo_id ON pr_events
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM repos
  WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'pr_events tenant mismatch');
END;

CREATE TRIGGER agent_memory_tenant_insert
BEFORE INSERT ON agent_memory
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM repos
  WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'agent_memory tenant mismatch');
END;

CREATE TRIGGER agent_memory_tenant_update
BEFORE UPDATE OF maintainer_id, repo_id ON agent_memory
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM repos
  WHERE id = NEW.repo_id AND maintainer_id = NEW.maintainer_id
)
BEGIN
  SELECT RAISE(ABORT, 'agent_memory tenant mismatch');
END;
