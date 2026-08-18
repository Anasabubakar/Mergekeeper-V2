export function formatTelegramNewPr(input: {
  repository: string;
  issueNumber: number;
  issueTitle: string;
  contributor: string;
}): string {
  return [
    " New PR — " + singleLine(input.repository),
    "Issue: #" + input.issueNumber + " — " + singleLine(input.issueTitle),
    "Opened by: " + singleLine(input.contributor)
  ].join("\n");
}

export function formatTelegramPreMergeStatus(input: {
  repository: string;
  pullRequestNumber: number;
  issueNumber: number;
  reviewSummary: string;
}): string {
  return [
    " Status — " + singleLine(input.repository) + " #" + input.pullRequestNumber,
    "Issue: #" + input.issueNumber,
    "Scope: \u2705 in scope",
    "CI: \u2705 passing",
    "Review: " + singleLine(input.reviewSummary)
  ].join("\n");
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
