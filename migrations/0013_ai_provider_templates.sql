ALTER TABLE maintainers ADD COLUMN ai_response_format TEXT NOT NULL DEFAULT 'openai_chat'
  CHECK (ai_response_format IN ('openai_chat', 'anthropic_messages'));

ALTER TABLE maintainers ADD COLUMN ai_provider_template TEXT;

ALTER TABLE ai_provider_setup_sessions ADD COLUMN response_format TEXT NOT NULL DEFAULT 'openai_chat'
  CHECK (response_format IN ('openai_chat', 'anthropic_messages'));

ALTER TABLE ai_provider_setup_sessions ADD COLUMN template_id TEXT;
