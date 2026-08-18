export type MaintainerControl =
  | { kind: "scope"; repository: string | null; issueNumber: number; note: string }
  | { kind: "hold"; repository: string | null; pullRequestNumber: number }
  | { kind: "release"; repository: string | null; pullRequestNumber: number }
  | { kind: "prioritize"; repository: string | null; issueNumber: number }
  | { kind: "status"; repository: string | null; pullRequestNumber: number };

const REPOSITORY = "(?:([A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)\\s+)?";
const ISSUE = "#([1-9][0-9]*)";
const PR = "(?:PR\\s+)?#([1-9][0-9]*)";

function positiveInteger(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function parseMaintainerControl(text: string | null): MaintainerControl | null {
  if (text === null) return null;
  const value = text.trim();
  let match = new RegExp("^" + REPOSITORY + "issue\\s+" + ISSUE + "\\s+scope\\s*:\\s*([\\s\\S]+)$", "i").exec(value);
  if (match !== null && match[3].trim().length > 0 && match[3].trim().length <= 3000) {
    const issueNumber = positiveInteger(match[2]);
    if (issueNumber === null) return null;
    return { kind: "scope", repository: match[1] ?? null, issueNumber, note: match[3].trim() };
  }

  match = new RegExp("^" + REPOSITORY + "hold\\s+" + PR + "$", "i").exec(value);
  if (match !== null) {
    const pullRequestNumber = positiveInteger(match[2]);
    return pullRequestNumber === null ? null : { kind: "hold", repository: match[1] ?? null, pullRequestNumber };
  }

  match = new RegExp("^" + REPOSITORY + "release\\s+hold\\s+" + PR + "$", "i").exec(value);
  if (match !== null) {
    const pullRequestNumber = positiveInteger(match[2]);
    return pullRequestNumber === null ? null : { kind: "release", repository: match[1] ?? null, pullRequestNumber };
  }

  match = new RegExp("^" + REPOSITORY + "prioritize\\s+issue\\s+" + ISSUE + "$", "i").exec(value);
  if (match !== null) {
    const issueNumber = positiveInteger(match[2]);
    return issueNumber === null ? null : { kind: "prioritize", repository: match[1] ?? null, issueNumber };
  }

  match = new RegExp("^" + REPOSITORY + "status\\s+" + PR + "$", "i").exec(value);
  if (match !== null) {
    const pullRequestNumber = positiveInteger(match[2]);
    return pullRequestNumber === null ? null : { kind: "status", repository: match[1] ?? null, pullRequestNumber };
  }

  return null;
}
