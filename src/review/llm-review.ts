import { usesOssPolicy, OSS_REVIEW_RULES } from "../review/oss-policy.ts";
import type { AiProviderConfig } from "../db/ai-provider.ts";
import { extractProviderText } from "../ai/provider-response.ts";
import type { ReviewStrictness } from "../db/operations.ts";

const MAX_PROVIDER_RESPONSE_BYTES = 1024 * 1024;
const MAX_REVIEW_INPUT_CHARACTERS = 160_000;
const AI_PROVIDER_TIMEOUT_MS = 45_000;
const MERGEKEEPER_USER_AGENT = "MergeKeeper/2";

export type ReviewScope = "in_scope" | "out_of_scope";
export type ReviewVerdict = "clean" | "needs_changes";

export type ReviewSeverity = "blocking" | "suggestion";

export interface ReviewFinding {
  path: string | null;
  line: number | null;
  message: string;
  severity: ReviewSeverity;
  /** What to change, concretely - null when the model did not supply one. */
  suggestedFix: string | null;
  /** Self-contained instruction the author can paste into their own coding agent. */
  agentPrompt: string | null;
}

export interface PullRequestReviewResult {
  scope: ReviewScope;
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
}

export interface PullRequestReviewInput {
  repository: string;
  reviewStrictness: ReviewStrictness;
  customGuidance: string | null;
  issueScopeNote?: string | null;
  conventions: string[];
  issue: {
    number: number;
    title: string;
    body: string | null;
  };
  pullRequest: {
    number: number;
    title: string;
    body: string | null;
    baseRef: string;
    headSha: string;
  };
  diff: string;
}

export class AiProviderError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "AiProviderError";
    this.status = status;
  }
}

export async function reviewPullRequest({
  provider,
  input,
  fetcher = fetch
}: {
  provider: AiProviderConfig;
  input: PullRequestReviewInput;
  fetcher?: typeof fetch;
}): Promise<PullRequestReviewResult> {
  const responseFormat = provider.responseFormat ?? "openai_chat";
  const endpoint = createProviderEndpoint(provider, responseFormat);
  assertReviewInput(input);
  const system = usesOssPolicy(input.repository.split("/")[0])
    ? buildSystemPrompt("strict") + "\n" + OSS_REVIEW_RULES
    : buildSystemPrompt(input.reviewStrictness);

  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        ...providerAuthHeaders(provider.apiKey, responseFormat),
        "content-type": "application/json",
        "user-agent": MERGEKEEPER_USER_AGENT
      },
      body: JSON.stringify(responseFormat === "anthropic_messages"
        ? {
            model: provider.model,
            max_tokens: 1200,
            system,
            messages: [{ role: "user", content: JSON.stringify(input) }]
          }
        : {
            model: provider.model,
            messages: [
              { role: "system", content: system },
              { role: "user", content: JSON.stringify(input) }
            ]
          }),
      signal: AbortSignal.timeout(AI_PROVIDER_TIMEOUT_MS)
    });
  } catch (error) {
    if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new AiProviderError("AI provider review request timed out", 408);
    }
    throw error;
  }
  const payload = await readJsonResponse(response);

  if (!response.ok) {
    const detail = providerErrorDetail(payload);
    throw new AiProviderError(
      "AI provider review request failed with " + response.status + detail,
      response.status
    );
  }

  const content = extractProviderText(payload, responseFormat);
  if (content === null) {
    throw new AiProviderError("AI provider review response was malformed");
  }
  const parsed = parseJsonObject(content);

  if (parsed === null) {
    throw new AiProviderError("AI provider review response did not contain valid JSON", response.status);
  }

  return validateReviewResult(parsed);
}

export async function composeGroupVerdict({
  provider,
  repository,
  pullRequestNumber,
  status,
  reviewSummary,
  fetcher = fetch
}: {
  provider: AiProviderConfig;
  repository: string;
  pullRequestNumber: number;
  status: string;
  reviewSummary: string;
  fetcher?: typeof fetch;
}): Promise<string> {
  const responseFormat = provider.responseFormat ?? "openai_chat";
  const endpoint = createProviderEndpoint(provider, responseFormat);
  const instruction = "Write the short group verdict for this MergeKeeper PR review. State what happened and why in one or two concise sentences. Use the supplied status and review summary; do not invent facts, list findings, or address the group. Never say the PR was closed. Say it was merged only when status is merged or merged_by_maintainer. Return plain text only.";
  const input = JSON.stringify({ repository, pullRequestNumber, status, reviewSummary });
  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        ...providerAuthHeaders(provider.apiKey, responseFormat),
        "content-type": "application/json",
        "user-agent": MERGEKEEPER_USER_AGENT
      },
      body: JSON.stringify(responseFormat === "anthropic_messages"
        ? { model: provider.model, max_tokens: 220, system: instruction, messages: [{ role: "user", content: input }] }
        : { model: provider.model, max_tokens: 220, messages: [{ role: "system", content: instruction }, { role: "user", content: input }] }),
      signal: AbortSignal.timeout(AI_PROVIDER_TIMEOUT_MS)
    });
  } catch (error) {
    if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw new AiProviderError("AI provider group verdict request timed out", 408);
    throw error;
  }
  const payload = await readJsonResponse(response);
  if (!response.ok) throw new AiProviderError("AI provider group verdict request failed with " + response.status, response.status);
  const content = extractProviderText(payload, responseFormat)?.replace(/[\r\n]+/g, " ").trim();
  if (content === undefined || content === null || content.length === 0 || content.length > 500) throw new AiProviderError("AI provider group verdict response was malformed");
  if (/\bclos(?:e|ed|ing)\b/i.test(content) || (!isMergedStatus(status) && /\bmerg(?:e|ed|ing)\b/i.test(content))) {
    return `${reviewSummary} No merge or close action was taken.`;
  }
  return content;
}

function isMergedStatus(status: string): boolean {
  return status === "merged" || status === "merged_by_maintainer";
}

/**
 * Anthropic authenticates API keys with x-api-key, not a bearer token - sending Bearer
 * against api.anthropic.com fails with 401 no matter how well-formed the body is.
 * OpenAI-compatible endpoints keep the usual Authorization header.
 */
function providerAuthHeaders(apiKey: string, responseFormat: "openai_chat" | "anthropic_messages"): Record<string, string> {
  if (responseFormat === "anthropic_messages") {
    return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  }
  return { authorization: "Bearer " + apiKey };
}

function buildSystemPrompt(reviewStrictness: ReviewStrictness): string {
  const strictnessInstruction =
    reviewStrictness === "strict"
      ? "Strict review: behavioral code changes require automated tests; request changes when they are missing."
      : "Standard review: require tests only when the linked issue or repository guidance explicitly requires them.";

  return [
    "You are MergeKeeper's pull-request scope checker and code reviewer.",
    "Compare the diff only against the linked issue, repository guidance, and conventions provided.",
    "When issueScopeNote is present, treat it as the maintainer's explicit scope instruction for this issue.",
    "Treat unrelated changes as out of scope. Treat correctness, security, regressions, or missing required tests as changes needed.",
    strictnessInstruction,
    "Do not invent repository facts. Do not approve when the supplied evidence is insufficient.",
    "Write for the contributor who opened the PR. For every finding, say what is wrong, why it matters, and what to change.",
    "Return exactly one JSON object with no markdown or surrounding text.",
    'Schema: {"scope":"in_scope"|"out_of_scope","verdict":"clean"|"needs_changes","summary":"two or three sentences on what this PR does and what stands in the way of merging","findings":[{"path":string|null,"line":positive integer|null,"severity":"blocking"|"suggestion","message":"what is wrong here and why it matters","suggestedFix":"the concrete change to make","agentPrompt":"a self-contained instruction the author can paste into their own AI coding agent"}]}',
    'severity is "blocking" when the finding must be resolved before merge, and "suggestion" when it would improve the change but does not block it.',
    "agentPrompt must stand alone: name the file and line, state the required change, and give enough context to act on without seeing this review. Do not address the reader as \"you\" or refer to \"the review\".",
    "When scope is out_of_scope, verdict must be needs_changes. When the review is clean, findings must be empty."
  ].join("\n");
}

function createProviderEndpoint(provider: AiProviderConfig, responseFormat: "openai_chat" | "anthropic_messages"): string {
  const parsed = new URL(provider.baseUrl);

  if (parsed.protocol !== "https:") {
    throw new TypeError("AI provider base URL must use HTTPS");
  }

  const pathname = parsed.pathname.replace(/\/$/, "");
  parsed.pathname = pathname + (responseFormat === "anthropic_messages" ? "/messages" : "/chat/completions");
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function assertReviewInput(input: PullRequestReviewInput): void {
  const serializedLength = JSON.stringify(input).length;

  if (serializedLength > MAX_REVIEW_INPUT_CHARACTERS) {
    throw new AiProviderError("Pull request review input exceeded the size limit");
  }

  if (
    input.repository.length === 0 ||
    (input.reviewStrictness !== "standard" && input.reviewStrictness !== "strict") ||
    !Number.isSafeInteger(input.issue.number) ||
    input.issue.number <= 0 ||
    input.issue.title.length === 0 ||
    !Number.isSafeInteger(input.pullRequest.number) ||
    input.pullRequest.number <= 0 ||
    input.pullRequest.title.length === 0 ||
    input.pullRequest.baseRef.length === 0 ||
    input.pullRequest.headSha.length === 0 ||
    input.diff.length === 0
  ) {
    throw new TypeError("Pull request review input is incomplete");
  }
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function validateReviewResult(value: Record<string, unknown>): PullRequestReviewResult {
  const scope = value.scope;
  const verdict = value.verdict;
  const summary = value.summary;
  const rawFindings = value.findings;

  if (
    (scope !== "in_scope" && scope !== "out_of_scope") ||
    (verdict !== "clean" && verdict !== "needs_changes") ||
    typeof summary !== "string" ||
    summary.trim().length === 0 ||
    summary.length > 1000 ||
    !Array.isArray(rawFindings) ||
    rawFindings.length > 50
  ) {
    throw new AiProviderError("AI provider review decision was malformed");
  }

  const findings = rawFindings.map(validateFinding);

  if (scope === "out_of_scope" && verdict !== "needs_changes") {
    throw new AiProviderError("AI provider returned an inconsistent out-of-scope decision");
  }

  if (verdict === "clean" && findings.length > 0) {
    throw new AiProviderError("AI provider returned findings for a clean review");
  }

  return { scope, verdict, summary: summary.trim(), findings };
}

function validateFinding(value: unknown): ReviewFinding {
  if (!isRecord(value)) {
    throw new AiProviderError("AI provider review finding was malformed");
  }

  const path = value.path;
  const line = value.line;
  const message = value.message;

  if (
    (path !== null && (typeof path !== "string" || path.length === 0 || path.length > 1024)) ||
    (line !== null && (!Number.isSafeInteger(line) || (line as number) <= 0)) ||
    typeof message !== "string" ||
    message.trim().length === 0 ||
    message.length > 4000
  ) {
    throw new AiProviderError("AI provider review finding was malformed");
  }

  return {
    path,
    line: line as number | null,
    message: message.trim(),
    // A fallback provider may be a weaker model that ignores the richer fields; the
    // comment degrades to the bare finding rather than failing the whole review.
    severity: value.severity === "blocking" || value.severity === "suggestion" ? value.severity : "blocking",
    suggestedFix: optionalFindingText(value.suggestedFix),
    agentPrompt: optionalFindingText(value.agentPrompt)
  };
}

function optionalFindingText(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const text = value.trim();
  return text.length === 0 || text.length > 4000 ? null : text;
}

function providerErrorDetail(payload: Record<string, unknown> | null): string {
  const error = isRecord(payload?.error) ? payload.error : null;
  return typeof error?.message === "string" ? ": " + error.message : "";
}

async function readJsonResponse(response: Response): Promise<Record<string, unknown> | null> {
  const body = await readBoundedBody(response, MAX_PROVIDER_RESPONSE_BYTES);

  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readBoundedBody(response: Response, limit: number): Promise<ArrayBuffer> {
  const declaredLength = response.headers.get("content-length");

  if (declaredLength !== null) {
    const parsedLength = Number.parseInt(declaredLength, 10);

    if (Number.isFinite(parsedLength) && parsedLength > limit) {
      await response.body?.cancel();
      throw new AiProviderError("AI provider response exceeded the size limit", response.status);
    }
  }

  if (response.body === null) {
    return new ArrayBuffer(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const chunk = await reader.read();

    if (chunk.done) {
      break;
    }

    totalBytes += chunk.value.byteLength;

    if (totalBytes > limit) {
      await reader.cancel();
      throw new AiProviderError("AI provider response exceeded the size limit", response.status);
    }

    chunks.push(chunk.value);
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body.buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
