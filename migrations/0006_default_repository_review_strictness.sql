UPDATE repos
SET review_strictness = 'standard',
    updated_at = CURRENT_TIMESTAMP
WHERE review_strictness IS NULL;
