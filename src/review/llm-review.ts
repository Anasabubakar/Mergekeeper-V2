import type { AiProviderConfig } from "../db/ai-provider.ts";
import type { ReviewStrictness } from "../db/operations.ts";

const MAX_PROVIDER_RESPONSE_BYTES = 1024 * 1024;
const MAX_REVIEW_INPUT_CHARACTERS = 160_000;
const MERGEKEEPER_USER_AGENT = "MergeKeeper/2";

export type ReviewScope = "in_scope" | "out_of_scope";
export type ReviewVerdict = "clean" | "needs_changes";

export interface ReviewFinding {
  path: string | null;
  line: number | null;
  message: string;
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
  const endpoint = createChatCompletionsEndpoint(provider.baseUrl);
  assertReviewInput(input);

  const response = await fetcher(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: "Bearer " + provider.apiKey,
      "content-type": "application/json",
      "user-agent": MERGEKEEPER_USER_AGENT
    },
    body: JSON.stringify({
      model: provider.model,
      messages: [
        {
          role: "system",
          content: buildSystemPrompt(input.reviewStrictness)
        },
        {
          role: "user",
          content: JSON.stringify(input)
        }
      ]
    })
  });
  const payload = await readJsonResponse(response);

  if (!response.ok) {
    const detail = providerErrorDetail(payload);
    throw new AiProviderError(
      "AI provider review request failed with " + response.status + detail,
      response.status
    );
  }

  const content = extractAssistantContent(payload);
  const parsed = parseJsonObject(content);

  if (parsed === null) {
    throw new AiProviderError("AI provider review response did not contain valid JSON", response.status);
  }

  return validateReviewResult(parsed);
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
    "Return exactly one JSON object with no markdown or surrounding text.",
    'Schema: {"scope":"in_scope"|"out_of_scope","verdict":"clean"|"needs_changes","summary":"one concise sentence","findings":[{"path":string|null,"line":positive integer|null,"message":"specific actionable finding"}]}',
    "When scope is out_of_scope, verdict must be needs_changes. When the review is clean, findings must be empty."
  ].join("\n");
}

function createChatCompletionsEndpoint(baseUrl: string): string {
  const parsed = new URL(baseUrl);

  if (parsed.protocol !== "https:") {
    throw new TypeError("AI provider base URL must use HTTPS");
  }

  const pathname = parsed.pathname.replace(/\/$/, "");
  parsed.pathname = pathname + "/chat/completions";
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

function extractAssistantContent(payload: Record<string, unknown> | null): string {
  const choices = Array.isArray(payload?.choices) ? payload.choices : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : null;
  const message = isRecord(firstChoice?.message) ? firstChoice.message : null;
  const content = message?.content;

  if (typeof content === "string" && content.length > 0) {
    return content;
  }

  if (Array.isArray(content)) {
    const text = content
      .filter(isRecord)
      .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .join("");

    if (text.length > 0) {
      return text;
    }
  }

  throw new AiProviderError("AI provider review response was malformed");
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
    message: message.trim()
  };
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
