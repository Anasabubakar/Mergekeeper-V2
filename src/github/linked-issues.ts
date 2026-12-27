interface IssueReference {
  index: number;
  issueNumber: number;
}

const BARE_ISSUE_REFERENCE = /(^|[\s([{:;,])#([1-9]\d*)\b/g;
const QUALIFIED_ISSUE_REFERENCE = /([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)\b/g;
const ISSUE_URL = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9]\d*)\b/gi;

export function extractLinkedIssueNumbers(
  body: string | null,
  repositoryFullName: string
): number[] {
  if (body === null || body.length === 0) {
    return [];
  }

  const repository = parseRepositoryFullName(repositoryFullName);
  const references: IssueReference[] = [];

  for (const match of body.matchAll(ISSUE_URL)) {
    if (isSameRepository(match[1], match[2], repository)) {
      addReference(references, match.index, match[3]);
    }
  }

  for (const match of body.matchAll(QUALIFIED_ISSUE_REFERENCE)) {
    if (isSameRepository(match[1], match[2], repository)) {
      addReference(references, match.index, match[3]);
    }
  }

  for (const match of body.matchAll(BARE_ISSUE_REFERENCE)) {
    const referenceOffset = match[1].length;
    addReference(references, match.index + referenceOffset, match[2]);
  }

  references.sort((left, right) => left.index - right.index);

  const uniqueIssueNumbers = new Set<number>();
  for (const reference of references) {
    uniqueIssueNumbers.add(reference.issueNumber);
  }

  return [...uniqueIssueNumbers];
}

function addReference(references: IssueReference[], index: number, value: string): void {
  const issueNumber = Number.parseInt(value, 10);

  if (Number.isSafeInteger(issueNumber) && issueNumber > 0) {
    references.push({ index, issueNumber });
  }
}

function parseRepositoryFullName(fullName: string): { owner: string; name: string } {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(fullName);

  if (match === null) {
    throw new TypeError("Repository full name must use the owner/name format");
  }

  return { owner: match[1].toLowerCase(), name: match[2].toLowerCase() };
}

function isSameRepository(
  owner: string,
  name: string,
  repository: { owner: string; name: string }
): boolean {
  return owner.toLowerCase() === repository.owner && name.toLowerCase() === repository.name;
}

// Conservative PR template syntax. Require one explicit closing verb per target.
export function extractClosingIssues(body: string | null, fullName: string): number[] {
  const issues = new Set<number>();
  let fence = "";
  const visible = (body ?? "").replace(/<!--[\s\S]*?(?:-->|$)/g, "\n");
  for (const line of visible.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (/^(?: {4}|\t|\s*>)/.test(line)) continue;
    const prose = line.replace(/(`+).*?\1/g, " ").split("`")[0];
    const pattern = /(?:^|[\s(,;])(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):?\s+((?:[\w.-]+\/[\w.-]+)?#[1-9]\d*|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*)(?=$|[\s,;.)!])/gi;
    for (const match of prose.matchAll(pattern)) {
      for (const number of extractLinkedIssueNumbers(match[1], fullName)) issues.add(number);
    }
  }
  return [...issues];
}
