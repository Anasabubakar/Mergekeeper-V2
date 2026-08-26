const DEPENDENCY_BOT_HANDLE = /^(?:dependabot|renovate)(?:\[bot\])?$/i;

/**
 * Dependency bots never link an issue, so they are the one contributor class where a
 * missing linked issue is expected rather than a signal that something needs review.
 */
export function isDependencyBotHandle(handle: string | null | undefined): boolean {
  return DEPENDENCY_BOT_HANDLE.test(handle?.trim() ?? "");
}
