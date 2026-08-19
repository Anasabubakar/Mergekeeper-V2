import type { AiResponseFormat } from "./provider-templates.ts";

export function extractProviderText(payload: Record<string, unknown> | null, format: AiResponseFormat): string | null {
  if (payload === null) return null;
  if (format === "anthropic_messages") {
    const content = payload.content;
    return extractContentParts(content);
  }
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const choice = isRecord(choices[0]) ? choices[0] : null;
  const message = isRecord(choice?.message) ? choice.message : null;
  const content = message?.content;
  return extractContentParts(content) ?? (typeof choice?.text === "string" && choice.text.length > 0 ? choice.text : null);
}

function extractContentParts(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (!Array.isArray(value)) return null;
  const text = value.filter(isRecord).map((part) => part.type === "text" && typeof part.text === "string" ? part.text : "").join("");
  return text.length > 0 ? text : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
