import type { AiProviderRecord } from "../db/ai-provider.ts";
import {
  AiProviderError,
  composeGroupVerdict,
  reviewPullRequest,
  type PullRequestReviewInput,
  type PullRequestReviewResult
} from "./llm-review.ts";

/**
 * Runs a review against the maintainer's providers in fallback order.
 *
 * A single provider is a single point of failure: one rate limit, cold start, or outage
 * used to turn into a "review unavailable" comment on the contributor's PR even though
 * another configured provider could have answered. Every provider-side failure moves on to
 * the next provider, and only an exhausted list surfaces as an error - so the failure path
 * the caller already handles now means "no provider could answer", not "the first one hiccuped".
 *
 * A malformed input is not retried: it would fail identically against every provider.
 */
export async function reviewPullRequestWithFallback({
  providers,
  input,
  fetcher
}: {
  providers: readonly AiProviderRecord[];
  input: PullRequestReviewInput;
  fetcher?: typeof fetch;
}): Promise<{ review: PullRequestReviewResult; providerUsed: AiProviderRecord }> {
  if (providers.length === 0) {
    throw new AiProviderError("No AI provider is configured");
  }

  const failures: string[] = [];
  let lastError: AiProviderError | null = null;

  for (const [index, provider] of providers.entries()) {
    try {
      const review = await reviewPullRequest({ provider, input, fetcher });
      if (index > 0) {
        console.log(JSON.stringify({ log: "ai_provider_fallback_succeeded", providerId: provider.id, priority: provider.priority, attempts: index + 1 }));
      }
      return { review, providerUsed: provider };
    } catch (error) {
      if (!(error instanceof AiProviderError)) {
        throw error;
      }
      lastError = error;
      failures.push(describeFailure(provider, error));
      console.error(
        JSON.stringify({
          log: "ai_provider_review_failed",
          providerId: provider.id,
          priority: provider.priority,
          status: error.status,
          remainingProviders: providers.length - index - 1,
          message: error.message
        })
      );
    }
  }

  throw exhaustedError(failures, lastError);
}

/** Same fallback walk for the short Telegram group verdict. */
export async function composeGroupVerdictWithFallback({
  providers,
  repository,
  pullRequestNumber,
  status,
  reviewSummary,
  fetcher
}: {
  providers: readonly AiProviderRecord[];
  repository: string;
  pullRequestNumber: number;
  status: string;
  reviewSummary: string;
  fetcher?: typeof fetch;
}): Promise<string> {
  if (providers.length === 0) {
    throw new AiProviderError("No AI provider is configured");
  }

  const failures: string[] = [];
  let lastError: AiProviderError | null = null;

  for (const provider of providers) {
    try {
      return await composeGroupVerdict({ provider, repository, pullRequestNumber, status, reviewSummary, fetcher });
    } catch (error) {
      if (!(error instanceof AiProviderError)) {
        throw error;
      }
      lastError = error;
      failures.push(describeFailure(provider, error));
      console.error(
        JSON.stringify({
          log: "ai_provider_group_verdict_failed",
          providerId: provider.id,
          priority: provider.priority,
          status: error.status,
          message: error.message
        })
      );
    }
  }

  throw exhaustedError(failures, lastError);
}

/**
 * Keeps the last provider's HTTP status on the aggregate error. Without it, a single
 * configured provider returning 503 would surface as a statusless failure and the
 * maintainer-facing log would no longer say why the review could not run.
 */
function exhaustedError(failures: string[], lastError: AiProviderError | null): AiProviderError {
  const detail = failures.length === 1 ? failures[0] : failures.join("; ");
  return new AiProviderError(
    (failures.length === 1 ? "AI provider failed: " : "All configured AI providers failed: ") + detail,
    lastError?.status ?? null
  );
}

function describeFailure(provider: AiProviderRecord, error: AiProviderError): string {
  return (provider.label ?? provider.model) + " (" + (error.status === null ? "no status" : String(error.status)) + ")";
}
