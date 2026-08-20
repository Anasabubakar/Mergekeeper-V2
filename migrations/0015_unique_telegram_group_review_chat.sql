CREATE UNIQUE INDEX telegram_group_reviews_chat_unique_idx
  ON telegram_group_reviews (telegram_chat_id);
