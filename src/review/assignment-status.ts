export type AssignmentStatus = "assigned_match" | "assigned_mismatch" | "unassigned";

export interface RecordedAssignment {
  assignee_handle: string;
  assignee_github_id: number | null;
}

export function determineAssignmentStatus(
  assignment: RecordedAssignment | null,
  openerHandle: string,
  openerGitHubId: number | null
): AssignmentStatus {
  if (assignment === null) {
    return "unassigned";
  }

  if (assignment.assignee_github_id !== null && openerGitHubId !== null) {
    return assignment.assignee_github_id === openerGitHubId
      ? "assigned_match"
      : "assigned_mismatch";
  }

  return normalizeHandle(assignment.assignee_handle) === normalizeHandle(openerHandle)
    ? "assigned_match"
    : "assigned_mismatch";
}

function normalizeHandle(value: string): string {
  return value.trim().replace(/^@/, "").toLowerCase();
}
