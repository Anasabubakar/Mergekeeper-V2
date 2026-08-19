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
    id: "hcnsec-deepseek",
    name: "HCNSEC DeepSeek",
    baseUrl: "https://api.hcnsec.cn/v1",
    defaultModel: "DeepSeek-V4-Pro",
    responseFormat: "openai_chat"
  }
];

export function findAiProviderTemplate(id: string): AiProviderTemplate | null {
  return AI_PROVIDER_TEMPLATES.find((template) => template.id === id) ?? null;
}
