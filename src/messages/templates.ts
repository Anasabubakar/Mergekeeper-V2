export function formatTelegramNewPr(input: {
  repository: string;
  pullRequestNumber: number;
  issueNumber: number;
  issueTitle: string;
  contributor: string;
  additionalIssueNumbers?: number[];
}): string {
  const additional = input.additionalIssueNumbers ?? [];
  return [
    " New PR — " + singleLine(input.repository),
    "Issue: #" + input.issueNumber + " — " + singleLine(input.issueTitle) +
      (additional.length === 0 ? "" : " (+" + additional.map((issueNumber) => "#" + issueNumber).join(", ") + ")"),
    "PR: #" + input.pullRequestNumber,
    "Opened by: " + singleLine(input.contributor)
  ].join("\n");
}

export function formatTelegramPreMergeStatus(input: {
  repository: string;
  pullRequestNumber: number;
  issueNumber: number | null;
  reviewSummary: string;
  scopeStatus?: "in_scope" | "needs_call";
  ciNote?: string;
}): string {
  return [
    " Status — " + singleLine(input.repository) + " #" + input.pullRequestNumber,
    "Issue: " + (input.issueNumber === null ? "not linked" : "#" + input.issueNumber),
    input.scopeStatus === "needs_call"
      ? "Scope: \u26a0\ufe0f needs your call"
      : "Scope: \u2705 in scope",
    "CI: \u2705 passing" + (input.ciNote === undefined ? "" : " (" + singleLine(input.ciNote) + ")"),
    "Review: " + singleLine(input.reviewSummary)
  ].join("\n");
}

export function formatTelegramReviewOutcome(input: {
  repository: string;
  pullRequestNumber: number;
  issueNumber: number;
  scopeStatus: "in_scope" | "needs_call";
  reviewSummary: string;
  ciStatus: "passing" | "failing" | "pending" | "missing" | "not_checked";
  action: string;
}): string {
  const ci = input.ciStatus === "passing"
    ? "\u2705 passing"
    : input.ciStatus === "failing"
      ? "\u274c failing"
      : input.ciStatus === "pending"
        ? "\u23f3 pending"
        : input.ciStatus === "missing"
          ? "\u26a0\ufe0f missing"
          : "not checked";
  return [
    " Review complete \u2014 " + singleLine(input.repository) + " #" + input.pullRequestNumber,
    "Issue: #" + input.issueNumber,
    input.scopeStatus === "in_scope" ? "Scope: \u2705 in scope" : "Scope: \u26a0\ufe0f needs your call",
    "CI: " + ci,
    "Review: " + singleLine(input.reviewSummary),
    "Action: " + singleLine(input.action)
  ].join("\n");
}

export function formatTelegramPrVerdict(input: {
  repository: string;
  pullRequestNumber: number;
  status: string | null;
  verdict: string;
}): string {
  const status = telegramPrStatus(input.status);
  return [
    status.marker + " " + status.label + " \u2014 " + singleLine(input.repository) + " #" + input.pullRequestNumber,
    singleLine(input.verdict)
  ].join("\n");
}

export function formatTelegramPrResult(input: {
  repository: string;
  pullRequestNumber: number;
  status: string | null;
  reviewSummary?: string | null;
  action?: string | null;
}): string {
  const status = telegramPrStatus(input.status);
  const lines = [status.marker + " " + status.label + " \u2014 " + singleLine(input.repository) + " #" + input.pullRequestNumber];
  if (input.reviewSummary !== undefined && input.reviewSummary !== null && input.reviewSummary.trim().length > 0) {
    lines.push("Review: " + singleLine(input.reviewSummary));
  }
  if (input.action !== undefined && input.action !== null && input.action.trim().length > 0) {
    lines.push("Action: " + singleLine(input.action));
  }
  return lines.join("\n");
}

export function formatGitHubMergeComment(input: {
  mergeMethod: "squash" | "merge";
  assignmentStatus: string | null;
  linkedIssueNumber: number | null;
  openerHandle: string;
}): string {
  const lines = ["**Merged**", "", "Merged with `" + input.mergeMethod + "`."];

  if (input.assignmentStatus === "assigned_match" && input.linkedIssueNumber !== null) {
    lines.push(
      "",
      "Point eligible: @" +
        input.openerHandle.replace(/^@/, "") +
        " was the recorded assignee for `#" +
        input.linkedIssueNumber +
        "`."
    );
  }

  return lines.join("\n");
}

export function formatTelegramOutOfScope(input: {
  repository: string;
  pullRequestNumber: number;
  issueNumber: number;
}): string {
  return [
    "\u26a0\ufe0f Out of scope — " + singleLine(input.repository) + " #" + input.pullRequestNumber,
    "Linked to #" + input.issueNumber + " but diff doesn't match.",
    "Your call — reply to merge / close / comment."
  ].join("\n");
}

export function formatTelegramMergeQueued(input: {
  repository: string;
  queued: number[];
  branchUpdated: number[];
}): string {
  const lines = [
    "Queued " + input.queued.length + " PR" + (input.queued.length === 1 ? "" : "s") +
      " — " + singleLine(input.repository),
    input.queued.map((pullRequestNumber) => "#" + pullRequestNumber).join(", ")
  ];

  if (input.branchUpdated.length > 0) {
    lines.push(
      input.branchUpdated.length === input.queued.length
        ? "All were out-of-date with the base branch; I updated their branches."
        : input.branchUpdated.map((pullRequestNumber) => "#" + pullRequestNumber).join(", ") +
            " were out-of-date; I updated their branches."
    );
  }

  lines.push("I'll merge each one as its CI passes — no further action needed.");
  return lines.join("\n");
}

export function formatTelegramMergeQueueSummary(input: {
  repository: string;
  merged: number[];
  failed: number[];
  cancelled: number[];
}): string {
  const lines = ["Queue complete — " + singleLine(input.repository)];

  if (input.merged.length > 0) {
    lines.push("✅ Merged: " + input.merged.map((number) => "#" + number).join(", "));
  }
  if (input.failed.length > 0) {
    lines.push("❌ Failed: " + input.failed.map((number) => "#" + number).join(", "));
  }
  if (input.cancelled.length > 0) {
    lines.push("⚠️ Stopped: " + input.cancelled.map((number) => "#" + number).join(", "));
  }

  return lines.join("\n");
}

/**
 * Stable, synchronous content hash used to suppress identical repeat notifications.
 * FNV-1a rather than crypto.subtle so callers stay synchronous; collision risk is
 * irrelevant here because a false match only skips one duplicate message.
 */
export function fingerprintNotification(value: string): string {
  let hash = 0x811c9dc5;

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }

  return hash.toString(16).padStart(8, "0");
}

function singleLine(value: string): string {
  return value.replace(/[\r\n\t ]+/g, " ").trim();
}

function telegramPrStatus(status: string | null): { marker: string; label: string } {
  switch (status) {
    case "merged":
    case "merged_by_maintainer":
      return { marker: "\u2705", label: "Merged" };
    case "awaiting_ci":
      return { marker: "\u23f3", label: "Awaiting CI" };
    case "needs_changes":
      return { marker: "\u274c", label: "Needs changes" };
    case "out_of_scope":
      return { marker: "\u26a0\ufe0f", label: "Out of scope" };
    case "missing_linked_issue":
    case "multiple_linked_issues":
    case "linked_issue_unresolved":
    case "needs_maintainer_decision":
      return { marker: "\u26a0\ufe0f", label: "Maintainer decision needed" };
    case "review_failed":
      return { marker: "\u274c", label: "Review failed" };
    default:
      return { marker: "\u26a0\ufe0f", label: "Review result" };
  }
}
