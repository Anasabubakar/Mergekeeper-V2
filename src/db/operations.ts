import {
  parseConnectedMcpJson,
  parseRemoteMcpServerUrl,
  serializeConnectedMcpServers,
  type RemoteMcpServerConfig
} from "../mcp/remote-server.ts";

export interface RepositoryRow {
  id: number;
  maintainer_id: number;
  github_repository_id: number;
  github_installation_id: number;
  owner: string;
  name: string;
  full_name: string;
  merge_permission: number;
  merge_method: "squash" | "merge";
  review_strictness: ReviewStrictness | null;
  custom_guidance: string | null;
  connected_mcp_json: string;
  active: number;
  dependency_bot_auto: number;
  created_at: string;
  updated_at: string;
}

export interface RepositoryInput {
  repositoryId: number;
  installationId: number;
  owner: string;
  name: string;
  fullName: string;
}

export interface RepositoryConfig {
  mergePermission: boolean;
  mergeMethod: "squash" | "merge";
  reviewStrictness: ReviewStrictness;
  customGuidance: string | null;
  dependencyBotAuto?: boolean;
}

export type ReviewStrictness = "standard" | "strict";

export interface InstallationRepositoryInput extends RepositoryInput {}

export interface AssignmentRow {
  id: number;
  maintainer_id: number;
  repo_id: number;
  github_issue_id: number | null;
  issue_number: number;
  assignee_handle: string;
  assignee_github_id: number | null;
  source: "telegram";
  created_at: string;
  updated_at: string;
}

export interface AssignmentInput {
  issueNumber: number;
  assigneeHandle: string;
  githubIssueId?: number | null;
  assigneeGitHubId?: number | null;
}

export interface PullRequestEventRow {
  id: number;
  maintainer_id: number;
  repo_id: number;
  github_pull_request_id: number;
  pr_number: number;
  linked_issue_id: number | null;
  linked_issue_number: number | null;
  opener_handle: string;
  opener_github_id: number | null;
  status: string;
  ci_status: string | null;
  scope_check_result: string | null;
  review_summary: string | null;
  assignment_status: string | null;
  last_reviewed_head_sha: string | null;
  last_delivery_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface PullRequestEventInput {
  pullRequestId: number;
  prNumber: number;
  openerHandle: string;
  linkedIssueId?: number | null;
  linkedIssueNumber?: number | null;
  openerGitHubId?: number | null;
  status: string;
  ciStatus?: string | null;
  scopeCheckResult?: string | null;
  reviewSummary?: string | null;
  assignmentStatus?: string | null;
  lastReviewedHeadSha?: string | null;
  lastDeliveryId?: string | null;
}

export interface AgentMemoryRow {
  id: number;
  maintainer_id: number;
  repo_id: number;
  memory_kind: string;
  content: string;
  source: string;
  source_ref: string | null;
  embedding_ref: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentMemoryInput {
  memoryKind: string;
  content: string;
  source: string;
  sourceRef?: string | null;
  embeddingRef?: string | null;
}

export interface IssueControlRow {
  maintainer_id: number;
  repo_id: number;
  issue_number: number;
  scope_note: string | null;
  priority: number;
  created_at: string;
  updated_at: string;
}

export interface PullRequestControlRow {
  maintainer_id: number;
  repo_id: number;
  pr_number: number;
  hold: number;
  created_at: string;
  updated_at: string;
}

export interface TelegramConversationRow {
  id: number;
  maintainer_id: number;
  role: "user" | "assistant";
  content: string;
  created_at: string;
}

export async function claimTelegramUpdate(
  database: D1Database,
  updateId: number,
  now = new Date()
): Promise<boolean> {
  if (!Number.isSafeInteger(updateId) || updateId < 0) {
    throw new TypeError("Telegram update ID must be a non-negative integer");
  }
  if (!Number.isFinite(now.getTime())) {
    throw new TypeError("Telegram update timestamp must be valid");
  }

  const result = await database
    .prepare(
      `INSERT OR IGNORE INTO telegram_updates (update_id, received_at)
       VALUES (?, ?)`
    )
    .bind(updateId, now.toISOString())
    .run();
  if (result.meta.changes === 1) {
    const expiresBefore = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    await database
      .prepare(`DELETE FROM telegram_updates WHERE received_at < ?`)
      .bind(expiresBefore)
      .run();
  }
  return result.meta.changes === 1;
}

export async function cancelTelegramBatch(
  database: D1Database,
  maintainerId: number,
  now = new Date()
): Promise<void> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  if (!Number.isFinite(now.getTime())) {
    throw new TypeError("Telegram batch cancellation timestamp must be valid");
  }
  await database
    .prepare(
      `INSERT INTO telegram_batch_controls (maintainer_id, cancel_after_ms, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (maintainer_id) DO UPDATE SET
         cancel_after_ms = excluded.cancel_after_ms,
         updated_at = excluded.updated_at`
    )
    .bind(maintainerId, now.getTime(), now.toISOString())
    .run();
}

export async function isTelegramBatchCancelled(
  database: D1Database,
  maintainerId: number,
  batchStartedAt: Date
): Promise<boolean> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  if (!Number.isFinite(batchStartedAt.getTime())) {
    throw new TypeError("Telegram batch start timestamp must be valid");
  }
  const row = await database
    .prepare(
      `SELECT cancel_after_ms
       FROM telegram_batch_controls
       WHERE maintainer_id = ?`
    )
    .bind(maintainerId)
    .first<{ cancel_after_ms: number }>();
  return row !== null
    && Number.isSafeInteger(row.cancel_after_ms)
    && row.cancel_after_ms >= batchStartedAt.getTime();
}

export interface RecentPullRequestState extends PullRequestEventRow {
  repository_full_name: string;
}

export async function addTelegramConversationMessage(
  database: D1Database,
  maintainerId: number,
  role: "user" | "assistant",
  content: string
): Promise<void> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  if (role !== "user" && role !== "assistant") {
    throw new TypeError("Conversation role must be user or assistant");
  }
  assertNonEmpty(content, "Conversation content");
  if (content.length > 12000) {
    throw new TypeError("Conversation content is too long");
  }

  await database
    .prepare(
      `INSERT INTO telegram_conversations (maintainer_id, role, content)
       VALUES (?, ?, ?)`
    )
    .bind(maintainerId, role, content)
    .run();

  await database
    .prepare(
      `DELETE FROM telegram_conversations
       WHERE maintainer_id = ?
         AND id NOT IN (
           SELECT id FROM telegram_conversations
           WHERE maintainer_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT 100
         )`
    )
    .bind(maintainerId, maintainerId)
    .run();
}

export async function listTelegramConversationMessages(
  database: D1Database,
  maintainerId: number,
  limit = 20
): Promise<TelegramConversationRow[]> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 100) {
    throw new TypeError("Conversation limit must be an integer between 1 and 100");
  }

  const result = await database
    .prepare(
      `SELECT id, maintainer_id, role, content, created_at
       FROM telegram_conversations
       WHERE maintainer_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`
    )
    .bind(maintainerId, limit)
    .all<TelegramConversationRow>();

  return result.results.reverse();
}

export async function listRecentPullRequestStates(
  database: D1Database,
  maintainerId: number,
  limit = 50
): Promise<RecentPullRequestState[]> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 100) {
    throw new TypeError("Pull request state limit must be an integer between 1 and 100");
  }

  const result = await database
    .prepare(
      `SELECT p.id, p.maintainer_id, p.repo_id, p.github_pull_request_id, p.pr_number,
              p.linked_issue_id, p.linked_issue_number, p.opener_handle, p.opener_github_id,
              p.status, p.ci_status, p.scope_check_result, p.review_summary,
              p.assignment_status, p.last_reviewed_head_sha, p.last_delivery_id,
              p.created_at, p.updated_at, r.full_name AS repository_full_name
       FROM pr_events p
       JOIN repos r ON r.id = p.repo_id AND r.maintainer_id = p.maintainer_id
       WHERE p.maintainer_id = ?
       ORDER BY p.updated_at DESC, p.id DESC
       LIMIT ?`
    )
    .bind(maintainerId, limit)
    .all<RecentPullRequestState>();

  return result.results;
}

export async function upsertIssueControl(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  issueNumber: number,
  input: { scopeNote?: string | null; priority?: boolean }
): Promise<IssueControlRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(issueNumber, "Issue number");
  assertOptionalString(input.scopeNote, "Issue scope note");
  await database.prepare(
    `INSERT INTO issue_controls (maintainer_id, repo_id, issue_number, scope_note, priority)
     VALUES (?, ?, ?, ?, COALESCE(?, 0))
     ON CONFLICT (repo_id, issue_number) DO UPDATE SET
       maintainer_id = excluded.maintainer_id,
       scope_note = COALESCE(excluded.scope_note, issue_controls.scope_note),
       priority = COALESCE(?, issue_controls.priority),
       updated_at = CURRENT_TIMESTAMP`
  ).bind(
    maintainerId,
    repoId,
    issueNumber,
    input.scopeNote ?? null,
    input.priority === undefined ? null : input.priority ? 1 : 0,
    input.priority === undefined ? null : input.priority ? 1 : 0
  ).run();
  return findIssueControl(database, maintainerId, repoId, issueNumber);
}

export async function findIssueControl(database: D1Database, maintainerId: number, repoId: number, issueNumber: number): Promise<IssueControlRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(issueNumber, "Issue number");
  return database.prepare(
    `SELECT maintainer_id, repo_id, issue_number, scope_note, priority, created_at, updated_at
     FROM issue_controls WHERE maintainer_id = ? AND repo_id = ? AND issue_number = ?`
  ).bind(maintainerId, repoId, issueNumber).first<IssueControlRow>();
}

export async function upsertPullRequestHold(database: D1Database, maintainerId: number, repoId: number, prNumber: number, hold: boolean): Promise<PullRequestControlRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(prNumber, "Pull request number");
  await database.prepare(
    `INSERT INTO pull_request_controls (maintainer_id, repo_id, pr_number, hold)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (repo_id, pr_number) DO UPDATE SET
       maintainer_id = excluded.maintainer_id,
       hold = excluded.hold,
       updated_at = CURRENT_TIMESTAMP`
  ).bind(maintainerId, repoId, prNumber, hold ? 1 : 0).run();
  return findPullRequestControl(database, maintainerId, repoId, prNumber);
}

export async function findPullRequestControl(database: D1Database, maintainerId: number, repoId: number, prNumber: number): Promise<PullRequestControlRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(prNumber, "Pull request number");
  return database.prepare(
    `SELECT maintainer_id, repo_id, pr_number, hold, created_at, updated_at
     FROM pull_request_controls WHERE maintainer_id = ? AND repo_id = ? AND pr_number = ?`
  ).bind(maintainerId, repoId, prNumber).first<PullRequestControlRow>();
}

export async function upsertRepository(
  database: D1Database,
  maintainerId: number,
  input: RepositoryInput
): Promise<RepositoryRow> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(input.repositoryId, "GitHub repository ID");
  assertPositiveSafeInteger(input.installationId, "GitHub installation ID");
  assertNonEmpty(input.owner, "Repository owner");
  assertNonEmpty(input.name, "Repository name");
  assertNonEmpty(input.fullName, "Repository full name");

  await database
    .prepare(
      `INSERT INTO repos (
         maintainer_id,
         github_repository_id,
         github_installation_id,
         owner,
         name,
         full_name,
         review_strictness
       )
       VALUES (?, ?, ?, ?, ?, ?, 'standard')
       ON CONFLICT (maintainer_id, github_repository_id) DO UPDATE SET
         github_installation_id = excluded.github_installation_id,
         owner = excluded.owner,
         name = excluded.name,
         full_name = excluded.full_name,
         active = 1,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(
      maintainerId,
      input.repositoryId,
      input.installationId,
      input.owner,
      input.name,
      input.fullName
    )
    .run();

  const repository = await findRepositoryByGitHubId(database, maintainerId, input.repositoryId);

  if (repository === null) {
    throw new Error("Repository was not available after upsert");
  }

  return repository;
}

export async function findRepositoryByGitHubId(
  database: D1Database,
  maintainerId: number,
  repositoryId: number
): Promise<RepositoryRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repositoryId, "GitHub repository ID");

  return database
    .prepare(
      `SELECT id, maintainer_id, github_repository_id, github_installation_id,
              owner, name, full_name, merge_permission, merge_method, review_strictness,
              custom_guidance, connected_mcp_json, active, dependency_bot_auto, created_at, updated_at
       FROM repos
       WHERE maintainer_id = ?
         AND github_repository_id = ?`
    )
    .bind(maintainerId, repositoryId)
    .first<RepositoryRow>();
}

export async function findRepositoryById(
  database: D1Database,
  maintainerId: number,
  repositoryId: number
): Promise<RepositoryRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repositoryId, "Repository ID");

  return database
    .prepare(
      `SELECT id, maintainer_id, github_repository_id, github_installation_id,
              owner, name, full_name, merge_permission, merge_method, review_strictness,
              custom_guidance, connected_mcp_json, active, dependency_bot_auto, created_at, updated_at
       FROM repos
       WHERE maintainer_id = ?
         AND id = ?`
    )
    .bind(maintainerId, repositoryId)
    .first<RepositoryRow>();
}

export async function findRepositoryByFullName(
  database: D1Database,
  maintainerId: number,
  fullName: string
): Promise<RepositoryRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertNonEmpty(fullName, "Repository full name");

  return database
    .prepare(
      `SELECT id, maintainer_id, github_repository_id, github_installation_id,
              owner, name, full_name, merge_permission, merge_method, review_strictness,
              custom_guidance, connected_mcp_json, active, dependency_bot_auto, created_at, updated_at
       FROM repos
       WHERE maintainer_id = ?
         AND full_name = ?`
    )
    .bind(maintainerId, fullName)
    .first<RepositoryRow>();
}

export async function listActiveRepositories(
  database: D1Database,
  maintainerId: number
): Promise<RepositoryRow[]> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");

  const result = await database
    .prepare(
      `SELECT id, maintainer_id, github_repository_id, github_installation_id,
              owner, name, full_name, merge_permission, merge_method, review_strictness,
              custom_guidance, connected_mcp_json, active, dependency_bot_auto, created_at, updated_at
       FROM repos
       WHERE maintainer_id = ?
         AND active = 1
       ORDER BY full_name COLLATE NOCASE, id`
    )
    .bind(maintainerId)
    .all<RepositoryRow>();

  return result.results;
}

export async function synchronizeInstallationRepositories(
  database: D1Database,
  maintainerId: number,
  installationId: number,
  repositories: InstallationRepositoryInput[]
): Promise<void> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(installationId, "GitHub installation ID");
  assertUniqueRepositoryInputs(repositories, installationId);

  const statements = [
    database
      .prepare(
        `UPDATE repos
         SET active = 0,
             updated_at = CURRENT_TIMESTAMP
         WHERE maintainer_id = ?
           AND github_installation_id = ?
           AND active = 1`
      )
      .bind(maintainerId, installationId),
    ...repositories.map((repository) => repositoryUpsertStatement(
      database,
      maintainerId,
      repository
    ))
  ];

  await database.batch(statements);
}

export async function deactivateInstallationRepositories(
  database: D1Database,
  maintainerId: number,
  installationId: number,
  repositoryIds: number[]
): Promise<void> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(installationId, "GitHub installation ID");
  assertUniquePositiveIntegers(repositoryIds, "GitHub repository ID");

  if (repositoryIds.length === 0) {
    return;
  }

  await database.batch(
    repositoryIds.map((repositoryId) =>
      database
        .prepare(
          `UPDATE repos
           SET active = 0,
               updated_at = CURRENT_TIMESTAMP
           WHERE maintainer_id = ?
             AND github_installation_id = ?
             AND github_repository_id = ?
             AND active = 1`
        )
        .bind(maintainerId, installationId, repositoryId)
    )
  );
}

export async function updateRepositoryConfig(
  database: D1Database,
  maintainerId: number,
  repositoryId: number,
  config: RepositoryConfig
): Promise<RepositoryRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repositoryId, "GitHub repository ID");
  assertMergeMethod(config.mergeMethod);
  assertReviewStrictness(config.reviewStrictness);
  assertOptionalString(config.customGuidance, "Custom guidance");

  await database
    .prepare(
      `UPDATE repos
       SET merge_permission = ?,
           merge_method = ?,
           review_strictness = ?,
           custom_guidance = ?,
           dependency_bot_auto = COALESCE(?, dependency_bot_auto),
           updated_at = CURRENT_TIMESTAMP
       WHERE maintainer_id = ?
         AND github_repository_id = ?`
    )
    .bind(
      config.mergePermission ? 1 : 0,
      config.mergeMethod,
      config.reviewStrictness,
      config.customGuidance ?? null,
      config.dependencyBotAuto === undefined ? null : config.dependencyBotAuto ? 1 : 0,
      maintainerId,
      repositoryId
    )
    .run();

  return findRepositoryByGitHubId(database, maintainerId, repositoryId);
}

export async function addRepositoryRemoteMcpServer(
  database: D1Database,
  maintainerId: number,
  repositoryId: number,
  url: string
): Promise<{ repository: RepositoryRow; server: RemoteMcpServerConfig } | null> {
  const repository = await findRepositoryById(database, maintainerId, repositoryId);

  if (repository === null || repository.active !== 1) {
    return null;
  }

  const server = parseRemoteMcpServerUrl(url);
  const servers = parseConnectedMcpJson(repository.connected_mcp_json);

  if (!servers.some((item) => item.id === server.id)) {
    servers.push(server);
  }

  const updated = await updateRepositoryConnectedMcpServers(
    database,
    maintainerId,
    repositoryId,
    servers
  );

  return updated === null ? null : { repository: updated, server };
}

export async function removeRepositoryRemoteMcpServer(
  database: D1Database,
  maintainerId: number,
  repositoryId: number,
  serverId: string
): Promise<RepositoryRow | null> {
  const repository = await findRepositoryById(database, maintainerId, repositoryId);

  if (repository === null || repository.active !== 1) {
    return null;
  }

  const servers = parseConnectedMcpJson(repository.connected_mcp_json);
  const remaining = servers.filter((server) => server.id !== serverId);

  if (remaining.length === servers.length) {
    throw new TypeError("Remote MCP server is not connected to this repository");
  }

  return updateRepositoryConnectedMcpServers(
    database,
    maintainerId,
    repositoryId,
    remaining
  );
}

async function updateRepositoryConnectedMcpServers(
  database: D1Database,
  maintainerId: number,
  repositoryId: number,
  servers: RemoteMcpServerConfig[]
): Promise<RepositoryRow | null> {
  await database
    .prepare(
      `UPDATE repos
       SET connected_mcp_json = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE maintainer_id = ?
         AND id = ?
         AND active = 1`
    )
    .bind(serializeConnectedMcpServers(servers), maintainerId, repositoryId)
    .run();

  return findRepositoryById(database, maintainerId, repositoryId);
}

export async function upsertIssueAssignment(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  input: AssignmentInput
): Promise<AssignmentRow> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(input.issueNumber, "Issue number");
  assertNonEmpty(input.assigneeHandle, "Assignee handle");
  assertOptionalPositiveSafeInteger(input.githubIssueId, "GitHub issue ID");
  assertOptionalPositiveSafeInteger(input.assigneeGitHubId, "Assignee GitHub ID");

  await database
    .prepare(
      `INSERT INTO issues_assignments (
         maintainer_id,
         repo_id,
         github_issue_id,
         issue_number,
         assignee_handle,
         assignee_github_id,
         source
       )
       VALUES (?, ?, ?, ?, ?, ?, 'telegram')
       ON CONFLICT (repo_id, issue_number) DO UPDATE SET
         maintainer_id = excluded.maintainer_id,
         github_issue_id = excluded.github_issue_id,
         assignee_handle = excluded.assignee_handle,
         assignee_github_id = excluded.assignee_github_id,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(
      maintainerId,
      repoId,
      input.githubIssueId ?? null,
      input.issueNumber,
      input.assigneeHandle,
      input.assigneeGitHubId ?? null
    )
    .run();

  const assignment = await findIssueAssignment(
    database,
    maintainerId,
    repoId,
    input.issueNumber
  );

  if (assignment === null) {
    throw new Error("Issue assignment was not available after upsert");
  }

  return assignment;
}

export async function findIssueAssignment(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  issueNumber: number
): Promise<AssignmentRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(issueNumber, "Issue number");

  return database
    .prepare(
      `SELECT id, maintainer_id, repo_id, github_issue_id, issue_number,
              assignee_handle, assignee_github_id, source, created_at, updated_at
       FROM issues_assignments
       WHERE maintainer_id = ?
         AND repo_id = ?
         AND issue_number = ?`
    )
    .bind(maintainerId, repoId, issueNumber)
    .first<AssignmentRow>();
}

export async function upsertPullRequestEvent(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  input: PullRequestEventInput
): Promise<PullRequestEventRow> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(input.pullRequestId, "GitHub pull request ID");
  assertPositiveSafeInteger(input.prNumber, "Pull request number");
  assertNonEmpty(input.openerHandle, "Pull request opener handle");
  assertNonEmpty(input.status, "Pull request status");
  assertOptionalPositiveSafeInteger(input.linkedIssueId, "Linked issue ID");
  assertOptionalPositiveSafeInteger(input.linkedIssueNumber, "Linked issue number");
  assertOptionalPositiveSafeInteger(input.openerGitHubId, "Opener GitHub ID");
  assertOptionalString(input.ciStatus, "CI status");
  assertOptionalString(input.scopeCheckResult, "Scope-check result");
  assertOptionalString(input.reviewSummary, "Review summary");
  assertOptionalString(input.assignmentStatus, "Assignment status");
  assertOptionalString(input.lastReviewedHeadSha, "Reviewed head SHA");
  assertOptionalString(input.lastDeliveryId, "GitHub delivery ID");

  await database
    .prepare(
      `INSERT INTO pr_events (
         maintainer_id,
         repo_id,
         github_pull_request_id,
         pr_number,
         linked_issue_id,
         linked_issue_number,
         opener_handle,
         opener_github_id,
         status,
         ci_status,
         scope_check_result,
         review_summary,
         assignment_status,
         last_reviewed_head_sha,
         last_delivery_id
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, github_pull_request_id) DO UPDATE SET
         maintainer_id = excluded.maintainer_id,
         pr_number = excluded.pr_number,
         linked_issue_id = excluded.linked_issue_id,
         linked_issue_number = excluded.linked_issue_number,
         opener_handle = excluded.opener_handle,
         opener_github_id = excluded.opener_github_id,
         status = excluded.status,
         ci_status = excluded.ci_status,
         scope_check_result = excluded.scope_check_result,
         review_summary = excluded.review_summary,
         assignment_status = excluded.assignment_status,
         last_reviewed_head_sha = excluded.last_reviewed_head_sha,
         last_delivery_id = excluded.last_delivery_id,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(
      maintainerId,
      repoId,
      input.pullRequestId,
      input.prNumber,
      input.linkedIssueId ?? null,
      input.linkedIssueNumber ?? null,
      input.openerHandle,
      input.openerGitHubId ?? null,
      input.status,
      input.ciStatus ?? null,
      input.scopeCheckResult ?? null,
      input.reviewSummary ?? null,
      input.assignmentStatus ?? null,
      input.lastReviewedHeadSha ?? null,
      input.lastDeliveryId ?? null
    )
    .run();

  const event = await findPullRequestEvent(
    database,
    maintainerId,
    repoId,
    input.pullRequestId
  );

  if (event === null) {
    throw new Error("Pull request event was not available after upsert");
  }

  return event;
}

export async function findPullRequestEvent(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  pullRequestId: number
): Promise<PullRequestEventRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(pullRequestId, "GitHub pull request ID");

  return database
    .prepare(
      `SELECT id, maintainer_id, repo_id, github_pull_request_id, pr_number,
              linked_issue_id, linked_issue_number, opener_handle, opener_github_id,
              status, ci_status, scope_check_result, review_summary,
              assignment_status, last_reviewed_head_sha, last_delivery_id,
              created_at, updated_at
       FROM pr_events
       WHERE maintainer_id = ?
         AND repo_id = ?
         AND github_pull_request_id = ?`
    )
    .bind(maintainerId, repoId, pullRequestId)
    .first<PullRequestEventRow>();
}

export async function findPullRequestEventByNumber(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  prNumber: number
): Promise<PullRequestEventRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(prNumber, "Pull request number");

  return database
    .prepare(
      `SELECT id, maintainer_id, repo_id, github_pull_request_id, pr_number,
              linked_issue_id, linked_issue_number, opener_handle, opener_github_id,
              status, ci_status, scope_check_result, review_summary,
              assignment_status, last_reviewed_head_sha, last_delivery_id,
              created_at, updated_at
       FROM pr_events
       WHERE maintainer_id = ?
         AND repo_id = ?
         AND pr_number = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`
    )
    .bind(maintainerId, repoId, prNumber)
    .first<PullRequestEventRow>();
}

export async function findPullRequestEventByHeadSha(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  headSha: string
): Promise<PullRequestEventRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertNonEmpty(headSha, "Pull request head SHA");

  return database
    .prepare(
      `SELECT id, maintainer_id, repo_id, github_pull_request_id, pr_number,
              linked_issue_id, linked_issue_number, opener_handle, opener_github_id,
              status, ci_status, scope_check_result, review_summary,
              assignment_status, last_reviewed_head_sha, last_delivery_id,
              created_at, updated_at
       FROM pr_events
       WHERE maintainer_id = ?
         AND repo_id = ?
         AND last_reviewed_head_sha = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`
    )
    .bind(maintainerId, repoId, headSha)
    .first<PullRequestEventRow>();
}

export async function updatePullRequestCiStatus(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  pullRequestId: number,
  headSha: string,
  ciStatus: string,
  deliveryId: string
): Promise<boolean> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(pullRequestId, "GitHub pull request ID");
  assertNonEmpty(headSha, "Pull request head SHA");
  assertNonEmpty(ciStatus, "CI status");
  assertNonEmpty(deliveryId, "GitHub delivery ID");

  const result = await database
    .prepare(
      `UPDATE pr_events
       SET ci_status = ?,
           last_delivery_id = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE maintainer_id = ?
         AND repo_id = ?
         AND github_pull_request_id = ?
         AND status = 'awaiting_ci'
         AND scope_check_result = 'in_scope'
         AND last_reviewed_head_sha = ?`
    )
    .bind(ciStatus, deliveryId, maintainerId, repoId, pullRequestId, headSha)
    .run();

  return result.meta.changes === 1;
}

export async function claimPullRequestDecision(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  pullRequestId: number,
  headSha: string,
  deliveryId: string
): Promise<boolean> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(pullRequestId, "GitHub pull request ID");
  assertNonEmpty(headSha, "Pull request head SHA");
  assertNonEmpty(deliveryId, "GitHub delivery ID");

  const result = await database
    .prepare(
      `UPDATE pr_events
       SET status = 'decision_in_progress',
           ci_status = 'passing',
           last_delivery_id = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE maintainer_id = ?
         AND repo_id = ?
         AND github_pull_request_id = ?
         AND status = 'awaiting_ci'
         AND scope_check_result = 'in_scope'
         AND last_reviewed_head_sha = ?`
    )
    .bind(deliveryId, maintainerId, repoId, pullRequestId, headSha)
    .run();

  return result.meta.changes === 1;
}

export async function completePullRequestDecision(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  pullRequestId: number,
  status: string
): Promise<boolean> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(pullRequestId, "GitHub pull request ID");
  assertNonEmpty(status, "Pull request decision status");

  const result = await database
    .prepare(
      `UPDATE pr_events
       SET status = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE maintainer_id = ?
         AND repo_id = ?
         AND github_pull_request_id = ?
         AND status = 'decision_in_progress'`
    )
    .bind(status, maintainerId, repoId, pullRequestId)
    .run();

  return result.meta.changes === 1;
}

export async function updatePullRequestStatus(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  prNumber: number,
  status: string
): Promise<boolean> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(prNumber, "Pull request number");
  assertNonEmpty(status, "Pull request status");

  const result = await database
    .prepare(
      `UPDATE pr_events
       SET status = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE maintainer_id = ?
         AND repo_id = ?
         AND pr_number = ?`
    )
    .bind(status, maintainerId, repoId, prNumber)
    .run();

  return result.meta.changes > 0;
}

export async function addAgentMemory(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  input: AgentMemoryInput
): Promise<number> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertNonEmpty(input.memoryKind, "Memory kind");
  assertNonEmpty(input.content, "Memory content");
  assertNonEmpty(input.source, "Memory source");
  assertOptionalString(input.sourceRef, "Memory source reference");
  assertOptionalString(input.embeddingRef, "Memory embedding reference");

  const result = await database
    .prepare(
      `INSERT INTO agent_memory (
         maintainer_id,
         repo_id,
         memory_kind,
         content,
         source,
         source_ref,
         embedding_ref
       )
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      maintainerId,
      repoId,
      input.memoryKind,
      input.content,
      input.source,
      input.sourceRef ?? null,
      input.embeddingRef ?? null
    )
    .run();

  if (!Number.isSafeInteger(result.meta.last_row_id) || result.meta.last_row_id <= 0) {
    throw new Error("Memory insert did not return a row ID");
  }

  return result.meta.last_row_id;
}

export async function upsertAgentMemory(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  input: AgentMemoryInput & { sourceRef: string }
): Promise<void> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertNonEmpty(input.memoryKind, "Memory kind");
  assertNonEmpty(input.content, "Memory content");
  assertNonEmpty(input.source, "Memory source");
  assertNonEmpty(input.sourceRef, "Memory source reference");
  assertOptionalString(input.embeddingRef, "Memory embedding reference");

  await database
    .prepare(
      `INSERT INTO agent_memory (
         maintainer_id, repo_id, memory_kind, content, source, source_ref, embedding_ref
       )
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (maintainer_id, repo_id, memory_kind, source_ref)
       WHERE source_ref IS NOT NULL
       DO UPDATE SET
         content = excluded.content,
         source = excluded.source,
         embedding_ref = excluded.embedding_ref,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(
      maintainerId,
      repoId,
      input.memoryKind,
      input.content,
      input.source,
      input.sourceRef,
      input.embeddingRef ?? null
    )
    .run();
}

export async function listAgentMemory(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  memoryKind?: string,
  limit = 100
): Promise<AgentMemoryRow[]> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertOptionalString(memoryKind, "Memory kind");
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1000) {
    throw new TypeError("Memory limit must be an integer between 1 and 1000");
  }

  if (memoryKind === undefined || memoryKind === null) {
    const result = await database
      .prepare(
        `SELECT id, maintainer_id, repo_id, memory_kind, content, source,
                source_ref, embedding_ref, created_at, updated_at
         FROM agent_memory
         WHERE maintainer_id = ?
           AND repo_id = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`
      )
      .bind(maintainerId, repoId, limit)
      .all<AgentMemoryRow>();

    return result.results;
  }

  const result = await database
    .prepare(
      `SELECT id, maintainer_id, repo_id, memory_kind, content, source,
              source_ref, embedding_ref, created_at, updated_at
       FROM agent_memory
       WHERE maintainer_id = ?
         AND repo_id = ?
         AND memory_kind = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`
    )
    .bind(maintainerId, repoId, memoryKind, limit)
    .all<AgentMemoryRow>();

  return result.results;
}

export async function listMaintainerAgentMemory(
  database: D1Database,
  maintainerId: number,
  limit = 100
): Promise<AgentMemoryRow[]> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1000) {
    throw new TypeError("Memory limit must be an integer between 1 and 1000");
  }

  const result = await database
    .prepare(
      `SELECT id, maintainer_id, repo_id, memory_kind, content, source,
              source_ref, embedding_ref, created_at, updated_at
       FROM agent_memory
       WHERE maintainer_id = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`
    )
    .bind(maintainerId, limit)
    .all<AgentMemoryRow>();

  return result.results;
}

const MERGE_INTENT_COLUMNS =
  `id, maintainer_id, repo_id, pr_number, github_pull_request_id, review_override,
   merge_method, state, waiting_on, attempts, branch_updates, last_head_sha,
   last_error, chat_id, batch_started_at_ms, requested_at, expires_at, updated_at`;

const DEFAULT_MERGE_INTENT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_NOTIFICATION_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export type MergeIntentState = "pending" | "merged" | "failed" | "cancelled" | "expired";

export interface MergeIntentRow {
  id: number;
  maintainer_id: number;
  repo_id: number;
  pr_number: number;
  github_pull_request_id: number | null;
  review_override: number;
  merge_method: "squash" | "merge" | null;
  state: MergeIntentState;
  waiting_on: "ci" | "branch_update";
  attempts: number;
  branch_updates: number;
  last_head_sha: string | null;
  last_error: string | null;
  chat_id: number;
  batch_started_at_ms: number;
  requested_at: string;
  expires_at: string;
  updated_at: string;
}

export interface MergeIntentInput {
  prNumber: number;
  chatId: number;
  reviewOverride: boolean;
  waitingOn: "ci" | "branch_update";
  githubPullRequestId?: number | null;
  mergeMethod?: "squash" | "merge" | null;
  lastHeadSha?: string | null;
  batchStartedAtMs?: number;
  ttlMs?: number;
}

/**
 * Records (or revives) the maintainer's intent to merge a pull request. The unique
 * (repo_id, pr_number) key means re-issuing a command refreshes the existing row and
 * resets its attempt counters rather than queueing a duplicate.
 */
export async function upsertMergeIntent(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  input: MergeIntentInput,
  now = new Date()
): Promise<MergeIntentRow> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(input.prNumber, "Pull request number");
  assertOptionalPositiveSafeInteger(input.githubPullRequestId, "GitHub pull request ID");

  if (input.mergeMethod !== undefined && input.mergeMethod !== null) {
    assertMergeMethod(input.mergeMethod);
  }
  if (input.waitingOn !== "ci" && input.waitingOn !== "branch_update") {
    throw new TypeError("Merge intent waiting_on must be ci or branch_update");
  }
  if (!Number.isFinite(now.getTime())) {
    throw new TypeError("Merge intent timestamp must be valid");
  }

  const ttlMs = input.ttlMs ?? DEFAULT_MERGE_INTENT_TTL_MS;
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const nowIso = now.toISOString();

  await database
    .prepare(
      `INSERT INTO merge_intents
         (maintainer_id, repo_id, pr_number, github_pull_request_id, review_override,
          merge_method, state, waiting_on, attempts, branch_updates, last_head_sha,
          last_error, chat_id, batch_started_at_ms, requested_at, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, 0, 0, ?, NULL, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, pr_number) DO UPDATE SET
         github_pull_request_id = COALESCE(excluded.github_pull_request_id, merge_intents.github_pull_request_id),
         review_override = excluded.review_override,
         merge_method = excluded.merge_method,
         state = 'pending',
         waiting_on = excluded.waiting_on,
         attempts = 0,
         branch_updates = 0,
         last_head_sha = COALESCE(excluded.last_head_sha, merge_intents.last_head_sha),
         last_error = NULL,
         chat_id = excluded.chat_id,
         batch_started_at_ms = excluded.batch_started_at_ms,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`
    )
    .bind(
      maintainerId,
      repoId,
      input.prNumber,
      input.githubPullRequestId ?? null,
      input.reviewOverride ? 1 : 0,
      input.mergeMethod ?? null,
      input.waitingOn,
      input.lastHeadSha ?? null,
      input.chatId,
      input.batchStartedAtMs ?? 0,
      nowIso,
      expiresAt,
      nowIso
    )
    .run();

  const row = await database
    .prepare(
      `SELECT ${MERGE_INTENT_COLUMNS}
       FROM merge_intents
       WHERE repo_id = ? AND pr_number = ?`
    )
    .bind(repoId, input.prNumber)
    .first<MergeIntentRow>();

  if (row === null) {
    throw new Error("Merge intent could not be recorded");
  }

  return row;
}

export async function findPendingMergeIntent(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  prNumber: number
): Promise<MergeIntentRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(prNumber, "Pull request number");

  return database
    .prepare(
      `SELECT ${MERGE_INTENT_COLUMNS}
       FROM merge_intents
       WHERE maintainer_id = ? AND repo_id = ? AND pr_number = ? AND state = 'pending'`
    )
    .bind(maintainerId, repoId, prNumber)
    .first<MergeIntentRow>();
}

/**
 * Fallback lookup for CI events that carry no pull_requests[] array (notably fork PRs).
 * Relies on the head SHA persisted by recordMergeIntentBranchUpdate on synchronize.
 */
export async function findPendingMergeIntentByHeadSha(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  headSha: string
): Promise<MergeIntentRow | null> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertNonEmpty(headSha, "Pull request head SHA");

  return database
    .prepare(
      `SELECT ${MERGE_INTENT_COLUMNS}
       FROM merge_intents
       WHERE maintainer_id = ? AND repo_id = ? AND state = 'pending' AND last_head_sha = ?
       ORDER BY pr_number ASC
       LIMIT 1`
    )
    .bind(maintainerId, repoId, headSha)
    .first<MergeIntentRow>();
}

export async function listPendingMergeIntents(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  limit = 20
): Promise<MergeIntentRow[]> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");

  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 100) {
    throw new TypeError("Merge intent limit must be between 1 and 100");
  }

  const result = await database
    .prepare(
      `SELECT ${MERGE_INTENT_COLUMNS}
       FROM merge_intents
       WHERE maintainer_id = ? AND repo_id = ? AND state = 'pending'
       ORDER BY pr_number ASC
       LIMIT ?`
    )
    .bind(maintainerId, repoId, limit)
    .all<MergeIntentRow>();

  return result.results;
}

export async function listRecentMergeIntents(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  sinceMs: number,
  now = new Date()
): Promise<MergeIntentRow[]> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");

  const since = new Date(now.getTime() - sinceMs).toISOString();
  const result = await database
    .prepare(
      `SELECT ${MERGE_INTENT_COLUMNS}
       FROM merge_intents
       WHERE maintainer_id = ? AND repo_id = ? AND updated_at >= ?
       ORDER BY pr_number ASC
       LIMIT 100`
    )
    .bind(maintainerId, repoId, since)
    .all<MergeIntentRow>();

  return result.results;
}

/**
 * Optimistic lock guarding against the burst of CI webhooks a single commit produces.
 * Mirrors claimPullRequestDecision: only the writer whose expectedUpdatedAt still
 * matches wins, so exactly one webhook attempts the merge.
 */
export async function claimMergeIntentAttempt(
  database: D1Database,
  intentId: number,
  expectedUpdatedAt: string,
  now = new Date()
): Promise<boolean> {
  assertPositiveSafeInteger(intentId, "Merge intent ID");
  assertNonEmpty(expectedUpdatedAt, "Merge intent updated_at");

  const result = await database
    .prepare(
      `UPDATE merge_intents
       SET attempts = attempts + 1,
           updated_at = ?
       WHERE id = ?
         AND state = 'pending'
         AND updated_at = ?`
    )
    .bind(now.toISOString(), intentId, expectedUpdatedAt)
    .run();

  return result.meta.changes === 1;
}

export async function recordMergeIntentBranchUpdate(
  database: D1Database,
  intentId: number,
  headSha: string | null,
  countsAsBranchUpdate = true,
  now = new Date()
): Promise<void> {
  assertPositiveSafeInteger(intentId, "Merge intent ID");

  await database
    .prepare(
      `UPDATE merge_intents
       SET last_head_sha = COALESCE(?, last_head_sha),
           branch_updates = branch_updates + ?,
           waiting_on = 'ci',
           updated_at = ?
       WHERE id = ? AND state = 'pending'`
    )
    .bind(headSha, countsAsBranchUpdate ? 1 : 0, now.toISOString(), intentId)
    .run();
}

export async function settleMergeIntent(
  database: D1Database,
  intentId: number,
  state: Exclude<MergeIntentState, "pending">,
  lastError: string | null = null,
  now = new Date()
): Promise<void> {
  assertPositiveSafeInteger(intentId, "Merge intent ID");

  if (state !== "merged" && state !== "failed" && state !== "cancelled" && state !== "expired") {
    throw new TypeError("Merge intent settle state is unsupported");
  }

  await database
    .prepare(
      `UPDATE merge_intents
       SET state = ?,
           last_error = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .bind(state, lastError === null ? null : lastError.slice(0, 1000), now.toISOString(), intentId)
    .run();
}

export async function cancelPendingMergeIntents(
  database: D1Database,
  maintainerId: number,
  repoId?: number,
  now = new Date()
): Promise<number> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");

  const result = repoId === undefined
    ? await database
        .prepare(
          `UPDATE merge_intents
           SET state = 'cancelled', updated_at = ?
           WHERE maintainer_id = ? AND state = 'pending'`
        )
        .bind(now.toISOString(), maintainerId)
        .run()
    : await database
        .prepare(
          `UPDATE merge_intents
           SET state = 'cancelled', updated_at = ?
           WHERE maintainer_id = ? AND repo_id = ? AND state = 'pending'`
        )
        .bind(now.toISOString(), maintainerId, repoId)
        .run();

  return result.meta.changes;
}

/**
 * Returns true when this notification should actually be sent. Suppresses an identical
 * repeat for the same (repo, pr, marker) until the cooldown elapses, so MergeKeeper's own
 * update-branch commit cannot make it spam itself over and over.
 */
export async function claimTelegramNotification(
  database: D1Database,
  maintainerId: number,
  repoId: number,
  prNumber: number,
  marker: string,
  fingerprint: string,
  cooldownMs = DEFAULT_NOTIFICATION_COOLDOWN_MS,
  now = new Date()
): Promise<boolean> {
  assertPositiveSafeInteger(maintainerId, "Maintainer ID");
  assertPositiveSafeInteger(repoId, "Repository ID");
  assertPositiveSafeInteger(prNumber, "Pull request number");
  assertNonEmpty(marker, "Notification marker");
  assertNonEmpty(fingerprint, "Notification fingerprint");

  const nowIso = now.toISOString();
  const cooldownBefore = new Date(now.getTime() - cooldownMs).toISOString();

  const result = await database
    .prepare(
      `INSERT INTO telegram_notifications
         (maintainer_id, repo_id, pr_number, marker, fingerprint, sent_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, pr_number, marker) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         sent_at = excluded.sent_at
       WHERE telegram_notifications.fingerprint <> excluded.fingerprint
          OR telegram_notifications.sent_at < ?`
    )
    .bind(maintainerId, repoId, prNumber, marker, fingerprint, nowIso, cooldownBefore)
    .run();

  if (result.meta.changes === 1) {
    const pruneBefore = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    await database
      .prepare(`DELETE FROM telegram_notifications WHERE sent_at < ?`)
      .bind(pruneBefore)
      .run();
  }

  return result.meta.changes === 1;
}

export interface PendingWorkRepository {
  maintainer_id: number;
  repo_id: number;
  github_repository_id: number;
  telegram_user_id: number;
}

/**
 * Repositories that still have queued merges, for the scheduled reconciler. Scoped to
 * maintainers who have not switched the agent off, so /off really does stop all work.
 */
export async function listRepositoriesWithPendingMergeIntents(
  database: D1Database,
  limit = 10,
  now = new Date()
): Promise<PendingWorkRepository[]> {
  const result = await database
    .prepare(
      `SELECT DISTINCT mi.maintainer_id, mi.repo_id, r.github_repository_id, m.telegram_user_id
       FROM merge_intents mi
       JOIN repos r ON r.id = mi.repo_id
       JOIN maintainers m ON m.id = mi.maintainer_id
       WHERE mi.state = 'pending'
         AND mi.expires_at > ?
         AND r.active = 1
         AND m.agent_enabled = 1
       LIMIT ?`
    )
    .bind(now.toISOString(), limit)
    .all<PendingWorkRepository>();

  return result.results;
}

/**
 * Active repositories, least recently polled first, so the supplemental GitHub poll
 * round-robins every repository instead of starving some behind the same busy few.
 */
export async function listAllActiveRepositoriesForPolling(
  database: D1Database,
  limit = 15
): Promise<RepositoryRow[]> {
  const result = await database
    .prepare(
      `SELECT r.*
       FROM repos r
       JOIN maintainers m ON m.id = r.maintainer_id
       WHERE r.active = 1
         AND m.agent_enabled = 1
       ORDER BY COALESCE(r.last_polled_at, '1970-01-01T00:00:00.000Z') ASC
       LIMIT ?`
    )
    .bind(limit)
    .all<RepositoryRow>();

  return result.results;
}

/** Advances the poll cursor whether or not the repository had missed work. */
export async function updateRepositoryLastPolledAt(
  database: D1Database,
  repositoryId: number,
  now = new Date()
): Promise<void> {
  await database
    .prepare("UPDATE repos SET last_polled_at = ? WHERE id = ?")
    .bind(now.toISOString(), repositoryId)
    .run();
}

export interface StalledPullRequest extends PullRequestEventRow {
  telegram_user_id: number;
  github_repository_id: number;
}

/**
 * Reviewed PRs still parked at awaiting_ci well after their last update. Normally the CI
 * webhook merges these; this catches the ones where that delivery never arrived or landed
 * before the review finished writing.
 */
export async function listStalledAwaitingCiPullRequests(
  database: D1Database,
  staleBefore: Date,
  limit = 10
): Promise<StalledPullRequest[]> {
  const result = await database
    .prepare(
      `SELECT p.id, p.maintainer_id, p.repo_id, p.github_pull_request_id, p.pr_number,
              p.linked_issue_id, p.linked_issue_number, p.opener_handle, p.opener_github_id,
              p.status, p.ci_status, p.scope_check_result, p.review_summary,
              p.assignment_status, p.last_reviewed_head_sha, p.last_delivery_id,
              p.created_at, p.updated_at,
              m.telegram_user_id, r.github_repository_id
       FROM pr_events p
       JOIN repos r ON r.id = p.repo_id
       JOIN maintainers m ON m.id = p.maintainer_id
       WHERE p.status = 'awaiting_ci'
         AND p.updated_at < ?
         AND p.last_reviewed_head_sha IS NOT NULL
         AND r.active = 1
         AND r.merge_permission = 1
         AND m.agent_enabled = 1
       ORDER BY p.updated_at ASC
       LIMIT ?`
    )
    .bind(staleBefore.toISOString(), limit)
    .all<StalledPullRequest>();

  return result.results;
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertUniqueRepositoryInputs(
  repositories: InstallationRepositoryInput[],
  installationId: number
): void {
  const repositoryIds = new Set<number>();
  const fullNames = new Set<string>();

  for (const repository of repositories) {
    assertPositiveSafeInteger(repository.repositoryId, "GitHub repository ID");
    assertPositiveSafeInteger(repository.installationId, "GitHub installation ID");
    assertNonEmpty(repository.owner, "Repository owner");
    assertNonEmpty(repository.name, "Repository name");
    assertNonEmpty(repository.fullName, "Repository full name");

    if (repository.installationId !== installationId) {
      throw new TypeError("Repository installation ID must match the synchronized installation");
    }

    const normalizedFullName = repository.fullName.toLowerCase();
    if (repositoryIds.has(repository.repositoryId) || fullNames.has(normalizedFullName)) {
      throw new TypeError("Installation repository list must not contain duplicates");
    }

    repositoryIds.add(repository.repositoryId);
    fullNames.add(normalizedFullName);
  }
}

function assertUniquePositiveIntegers(values: number[], label: string): void {
  const seen = new Set<number>();

  for (const value of values) {
    assertPositiveSafeInteger(value, label);
    if (seen.has(value)) {
      throw new TypeError(`${label} list must not contain duplicates`);
    }
    seen.add(value);
  }
}

function repositoryUpsertStatement(
  database: D1Database,
  maintainerId: number,
  input: InstallationRepositoryInput
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO repos (
         maintainer_id,
         github_repository_id,
         github_installation_id,
         owner,
         name,
         full_name,
         review_strictness
       )
       VALUES (?, ?, ?, ?, ?, ?, 'standard')
       ON CONFLICT (maintainer_id, github_repository_id) DO UPDATE SET
         github_installation_id = excluded.github_installation_id,
         owner = excluded.owner,
         name = excluded.name,
         full_name = excluded.full_name,
         active = 1,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(
      maintainerId,
      input.repositoryId,
      input.installationId,
      input.owner,
      input.name,
      input.fullName
    );
}

function assertOptionalPositiveSafeInteger(value: number | null | undefined, label: string): void {
  if (value !== null && value !== undefined) {
    assertPositiveSafeInteger(value, label);
  }
}

function assertNonEmpty(value: string, label: string): void {
  if (value.length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}

function assertOptionalString(value: string | null | undefined, label: string): void {
  if (value !== null && value !== undefined && value.length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}

function assertMergeMethod(value: string): asserts value is "squash" | "merge" {
  if (value !== "squash" && value !== "merge") {
    throw new TypeError("Merge method must be squash or merge");
  }
}

function assertReviewStrictness(value: string): asserts value is ReviewStrictness {
  if (value !== "standard" && value !== "strict") {
    throw new TypeError("Review strictness must be standard or strict");
  }
}
