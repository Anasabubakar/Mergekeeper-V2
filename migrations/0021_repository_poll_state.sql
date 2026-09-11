PRAGMA foreign_keys = ON;

-- Cursor for the supplemental GitHub-side poller: tracks when each repo was last checked
-- against the live GitHub PR list, so the poller can round-robin every active repo instead
-- of starving some behind others when there are many installations.
ALTER TABLE repos ADD COLUMN last_polled_at TEXT;
