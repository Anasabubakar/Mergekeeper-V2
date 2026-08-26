ALTER TABLE maintainers
  ADD COLUMN agent_enabled INTEGER NOT NULL DEFAULT 1 CHECK (agent_enabled IN (0, 1));
