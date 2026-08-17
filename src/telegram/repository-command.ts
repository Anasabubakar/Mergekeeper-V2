export type RepositoryCommand =
  | { repository: string; action: "show" }
  | { repository: string; action: "merge"; value: boolean }
  | { repository: string; action: "method"; value: "squash" | "merge" }
  | { repository: string; action: "strictness"; value: "standard" | "strict" }
  | { repository: string; action: "guidance"; value: string | null };

const MAX_GUIDANCE_CHARACTERS = 3000;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseRepositoryCommand(argument: string | null): RepositoryCommand | null {
  if (argument === null) {
    return null;
  }

  const match = /^(\S+)\s+([\s\S]+)$/.exec(argument.trim());

  if (match === null || !REPOSITORY_PATTERN.test(match[1])) {
    return null;
  }

  const repository = match[1];
  const action = match[2].trim();
  const normalizedAction = action.toLowerCase();

  if (normalizedAction === "show") {
    return { repository, action: "show" };
  }

  if (normalizedAction === "merge on" || normalizedAction === "merge off") {
    return { repository, action: "merge", value: normalizedAction.endsWith("on") };
  }

  if (normalizedAction === "method squash" || normalizedAction === "method merge") {
    return {
      repository,
      action: "method",
      value: normalizedAction.endsWith("squash") ? "squash" : "merge"
    };
  }

  if (
    normalizedAction === "strictness standard" ||
    normalizedAction === "strictness strict"
  ) {
    return {
      repository,
      action: "strictness",
      value: normalizedAction.endsWith("standard") ? "standard" : "strict"
    };
  }

  if (normalizedAction === "guidance clear") {
    return { repository, action: "guidance", value: null };
  }

  const guidance = /^guidance\s+([\s\S]+)$/i.exec(action)?.[1].trim() ?? null;

  if (
    guidance !== null &&
    guidance.length > 0 &&
    guidance.length <= MAX_GUIDANCE_CHARACTERS
  ) {
    return { repository, action: "guidance", value: guidance };
  }

  return null;
}
