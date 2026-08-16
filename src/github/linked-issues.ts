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
