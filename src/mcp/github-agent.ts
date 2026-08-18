import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";

import { createGitHubInstallationToken } from "../github/app-auth.ts";
import { getGitHubCiStatus } from "../github/ci-client.ts";
import { getGitHubIssue } from "../github/issue-client.ts";
import {
  getGitHubPullRequestState,
  mergeGitHubPullRequest
} from "../github/merge-client.ts";
import { getGitHubPullRequestDiff } from "../github/pull-request-client.ts";
import {
  createGitHubIssueComment,
  createGitHubPullRequestReview
} from "../github/review-client.ts";
import {
  type GitHubMcpProps,
  validateGitHubMcpProps
} from "./connector-props.ts";

export class GitHubMcpAgent extends McpAgent<Env, unknown, GitHubMcpProps> {
  server = new McpServer({ name: "MergeKeeper GitHub", version: "2.0.0" });

  async init(): Promise<void> {
    this.server.tool(
      "get_issue",
      "Get the linked GitHub issue for this repository.",
      { issueNumber: z.number().int().positive() },
      async ({ issueNumber }) => this.withToken((props, token) =>
        getGitHubIssue({
          owner: props.owner,
          repository: props.repository,
          issueNumber,
          token
        })
      ).then(jsonToolResult)
    );

    this.server.tool(
      "get_pull_request_diff",
      "Get the bounded unified diff for a pull request in this repository.",
      { pullRequestNumber: z.number().int().positive() },
      async ({ pullRequestNumber }) => this.withToken((props, token) =>
        getGitHubPullRequestDiff({
          owner: props.owner,
          repository: props.repository,
          pullRequestNumber,
          token
        })
      ).then(jsonToolResult)
    );

    this.server.tool(
      "get_ci_status",
      "Get GitHub check-run and commit-status state for a commit reference.",
      {
        ref: z.string().min(1).refine((value) => !/\s/.test(value), {
          message: "Commit reference must not contain whitespace"
        })
      },
      async ({ ref }) => this.withToken((props, token) =>
        getGitHubCiStatus({
          owner: props.owner,
          repository: props.repository,
          ref,
          token
        })
      ).then(jsonToolResult)
    );

    this.server.tool(
      "get_pull_request_state",
      "Get the current state, draft flag, head SHA, and mergeability of a pull request.",
      { pullRequestNumber: z.number().int().positive() },
      async ({ pullRequestNumber }) => this.withToken((props, token) =>
        getGitHubPullRequestState({
          owner: props.owner,
          repository: props.repository,
          pullRequestNumber,
          token
        })
      ).then(jsonToolResult)
    );

    this.server.tool(
      "review_pull_request",
      "Submit an approval, change request, or review comment on a pull request.",
      {
        pullRequestNumber: z.number().int().positive(),
        event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
        body: z.string().trim().min(1).max(65_536),
        commitId: z.string().min(1).optional()
      },
      async ({ pullRequestNumber, event, body, commitId }) =>
        this.withToken((props, token) =>
          createGitHubPullRequestReview({
            owner: props.owner,
            repository: props.repository,
            pullRequestNumber,
            token,
            event,
            body,
            commitId
          })
        ).then(jsonToolResult)
    );

    this.server.tool(
      "comment_on_issue",
      "Post a comment on a GitHub issue or pull request thread.",
      {
        issueNumber: z.number().int().positive(),
        body: z.string().trim().min(1).max(65_536)
      },
      async ({ issueNumber, body }) => this.withToken((props, token) =>
        createGitHubIssueComment({
          owner: props.owner,
          repository: props.repository,
          issueNumber,
          token,
          body
        })
      ).then(jsonToolResult)
    );

    this.server.tool(
      "merge_pull_request",
      "Merge a pull request using the reviewed head SHA and repository-selected method.",
      {
        pullRequestNumber: z.number().int().positive(),
        headSha: z.string().min(1).refine((value) => !/\s/.test(value), {
          message: "Head SHA must not contain whitespace"
        }),
        mergeMethod: z.enum(["squash", "merge"])
      },
      async ({ pullRequestNumber, headSha, mergeMethod }) =>
        this.withToken((props, token) =>
          mergeGitHubPullRequest({
            owner: props.owner,
            repository: props.repository,
            pullRequestNumber,
            token,
            headSha,
            mergeMethod
          })
        ).then(jsonToolResult)
    );
  }

  private async withToken<T>(
    operation: (props: GitHubMcpProps, token: string) => Promise<T>
  ): Promise<T> {
    const props = validateGitHubMcpProps(this.props);
    const installationToken = await createGitHubInstallationToken({
      appId: this.env.GITHUB_APP_ID,
      installationId: props.installationId,
      privateKey: this.env.GITHUB_APP_PRIVATE_KEY
    });

    return operation(props, installationToken.token);
  }
}

function jsonToolResult(value: unknown): { content: [{ type: "text"; text: string }] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}
