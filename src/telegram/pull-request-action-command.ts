export type PullRequestActionCommand =
  | {
      kind: "merge" | "close";
      repository: string;
      pullRequestNumber: number;
      reviewOverride?: boolean;
      mergeMethod?: "squash" | "merge";
      /** Start of the Telegram batch this merge belongs to, so a later /stop can cancel it. */
      batchStartedAtMs?: number;
      /**
       * Set when a webhook is resuming a queued merge rather than the maintainer asking
       * directly. Suppresses the pre-merge digest, which is a useful confirmation when you
       * just typed the command and pure noise on every automatic retry.
       */
      resumed?: boolean;
    }
  | {
      kind: "comment";
      repository: string;
      pullRequestNumber: number;
      body: string;
    };

const REPOSITORY = "([A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)";
const SIMPLE_ACTION_PATTERN = new RegExp(
  "^" + REPOSITORY + "\\s+(merge|close)\\s+PR\\s+#([1-9][0-9]*)\\s*[.]?$",
  "i"
);
const COMMENT_ACTION_PATTERN = new RegExp(
  "^" + REPOSITORY + "\\s+comment\\s+PR\\s+#([1-9][0-9]*)\\s*:\\s*([\\s\\S]+)$",
  "i"
);

export function parsePullRequestActionCommand(
  text: string | null
): PullRequestActionCommand | null {
  if (text === null) {
    return null;
  }

  const trimmed = text.trim();
  const simpleMatch = SIMPLE_ACTION_PATTERN.exec(trimmed);

  if (simpleMatch !== null) {
    const pullRequestNumber = parsePullRequestNumber(simpleMatch[3]);

    if (pullRequestNumber === null) {
      return null;
    }

    return {
      kind: simpleMatch[2].toLowerCase() as "merge" | "close",
      repository: simpleMatch[1],
      pullRequestNumber
    };
  }

  const commentMatch = COMMENT_ACTION_PATTERN.exec(trimmed);

  if (commentMatch === null) {
    return null;
  }

  const pullRequestNumber = parsePullRequestNumber(commentMatch[2]);
  const body = commentMatch[3].trim();

  if (pullRequestNumber === null || body.length === 0 || body.length > 65_536) {
    return null;
  }

  return {
    kind: "comment",
    repository: commentMatch[1],
    pullRequestNumber,
    body
  };
}

function parsePullRequestNumber(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
