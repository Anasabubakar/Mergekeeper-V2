export type AiResponseFormat = "openai_chat" | "anthropic_messages";

export interface AiProviderTemplate {
  id: string;
  name: string;
  baseUrl: string;
  defaultModel: string;
  responseFormat: AiResponseFormat;
}

// Keep this list limited to providers and defaults verified by the project configuration.
export const AI_PROVIDER_TEMPLATES: readonly AiProviderTemplate[] = [
  {
    id: "groq",
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    responseFormat: "openai_chat"
  },
  {
    id: "google-gemini",
    name: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-flash",
    responseFormat: "openai_chat"
  },
  {
    id: "hcnsec-deepseek",
    name: "HCNSEC DeepSeek",
    baseUrl: "https://api.hcnsec.cn/v1",
    defaultModel: "DeepSeek-V4-Pro",
    responseFormat: "openai_chat"
  },
  {
    id: "anthropic",
    name: "Anthropic Claude",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-opus-5",
    responseFormat: "anthropic_messages"
  }
];

export function findAiProviderTemplate(id: string): AiProviderTemplate | null {
  return AI_PROVIDER_TEMPLATES.find((template) => template.id === id) ?? null;
}
