CREATE UNIQUE INDEX agent_memory_source_identity_idx
  ON agent_memory (maintainer_id, repo_id, memory_kind, source_ref)
  WHERE source_ref IS NOT NULL;
