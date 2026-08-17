export interface AssignmentInstruction {
  repository: string | null;
  issueNumber: number;
  assigneeHandle: string;
}

const ASSIGNMENT_PATTERN =
  /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s+)?issue\s+#([1-9][0-9]*)\s+is\s+assigned\s+to\s+@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\s*[.]?$/i;

export function parseAssignmentInstruction(text: string | null): AssignmentInstruction | null {
  if (text === null) {
    return null;
  }

  const match = ASSIGNMENT_PATTERN.exec(text.trim());

  if (match === null || match[3].includes("--")) {
    return null;
  }

  const issueNumber = Number.parseInt(match[2], 10);

  if (!Number.isSafeInteger(issueNumber)) {
    return null;
  }

  return {
    repository: match[1] ?? null,
    issueNumber,
    assigneeHandle: match[3]
  };
}
