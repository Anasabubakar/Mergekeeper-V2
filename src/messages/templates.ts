export function formatTelegramNewPr(input: {
  repository: string;
  pullRequestNumber: number;
  issueNumber: number;
  issueTitle: string;
  contributor: string;
}): string {
  return [
    " New PR — " + singleLine(input.repository),
    "Issue: #" + input.issueNumber + " — " + singleLine(input.issueTitle),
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

function singleLine(value: string): string {
  return value.replace(/[\r\n\t ]+/g, " ").trim();
}
