ALTER TABLE repos
ADD COLUMN merge_method TEXT NOT NULL DEFAULT 'squash'
CHECK (merge_method IN ('squash', 'merge'));
