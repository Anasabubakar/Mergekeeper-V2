import assert from "node:assert/strict";
import test from "node:test";

import { AiProviderError, reviewPullRequest } from "../src/review/llm-review.ts";

const provider = {
  apiKey: "sk-test-provider-key",
  baseUrl: "https://api.example.test/v1",
  model: "gpt-5.6-sol"
};

const input = {
  repository: "example-org/example-repo",
  reviewStrictness: "strict",
  customGuidance: "Require regression tests.",
  issueScopeNote: "Limit the change to durable review state.",
  conventions: ["Tests accompany behavior changes."],
  issue: {
    number: 42,
    title: "Persist review state",
    body: "Store review state in D1."
  },
  pullRequest: {
    number: 73,
    title: "Persist PR review state",
    body: "Fixes #42.",
    baseRef: "main",
    headSha: "abc123"
  },
  diff: "diff --git a/src/state.ts b/src/state.ts\n+await saveReview();"
};

test("calls an OpenAI-compatible chat completions endpoint and validates a clean review", async () => {
  let capturedRequest;
  const result = await reviewPullRequest({
    provider,
    input,
    fetcher: async (request, init) => {
      capturedRequest = new Request(request, init);
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                scope: "in_scope",
                verdict: "clean",
                summary: "The change matches the issue and includes coverage.",
                findings: []
              })
            }
          }
        ]
      });
    }
  });

  assert.deepEqual(result, {
    scope: "in_scope",
    verdict: "clean",
    summary: "The change matches the issue and includes coverage.",
    findings: []
  });
  assert.equal(capturedRequest.url, "https://api.example.test/v1/chat/completions");
  assert.equal(capturedRequest.method, "POST");
  assert.equal(capturedRequest.headers.get("authorization"), "Bearer sk-test-provider-key");
  const requestBody = await capturedRequest.json();
  assert.equal(requestBody.model, "gpt-5.6-sol");
  assert.equal(requestBody.messages[0].role, "system");
  assert.match(requestBody.messages[0].content, /behavioral code changes require automated tests/);
  assert.deepEqual(JSON.parse(requestBody.messages[1].content), input);
});

test("defines standard review without adding a general test requirement", async () => {
  let capturedRequest;

  await reviewPullRequest({
    provider,
    input: { ...input, reviewStrictness: "standard" },
    fetcher: async (request, init) => {
      capturedRequest = new Request(request, init);
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                scope: "in_scope",
                verdict: "clean",
                summary: "The change matches the issue.",
                findings: []
              })
            }
          }
        ]
      });
    }
  });

  const requestBody = await capturedRequest.json();
  assert.match(
    requestBody.messages[0].content,
    /require tests only when the linked issue or repository guidance explicitly requires them/
  );
  assert.doesNotMatch(
    requestBody.messages[0].content,
    /behavioral code changes require automated tests/
  );
});

test("rejects unsupported review strictness before calling the provider", async () => {
  let calls = 0;

  await assert.rejects(
    reviewPullRequest({
      provider,
      input: { ...input, reviewStrictness: "relaxed" },
      fetcher: async () => {
        calls += 1;
        return Response.json({});
      }
    }),
    /review input is incomplete/
  );
  assert.equal(calls, 0);
});

test("accepts text-part content and returns actionable findings", async () => {
  const result = await reviewPullRequest({
    provider,
    input,
    fetcher: async () =>
      Response.json({
        choices: [
          {
            message: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    scope: "in_scope",
                    verdict: "needs_changes",
                    summary: "The write failure is not handled.",
                    findings: [
                      {
                        path: "src/state.ts",
                        line: 18,
                        message: "Handle and surface the D1 write failure."
                      }
                    ]
                  })
                }
              ]
            }
          }
        ]
      })
  });

  assert.equal(result.verdict, "needs_changes");
  // A model that ignores the richer fields still yields a usable finding: the comment
  // degrades to problem-only rather than the whole review failing.
  assert.deepEqual(result.findings[0], {
    path: "src/state.ts",
    line: 18,
    message: "Handle and surface the D1 write failure.",
    severity: "blocking",
    suggestedFix: null,
    agentPrompt: null
  });
});

test("carries severity, suggested fix, and the agent prompt through to the finding", async () => {
  const result = await reviewPullRequest({
    provider,
    input,
    fetcher: async () =>
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                scope: "in_scope",
                verdict: "needs_changes",
                summary: "The write failure is not handled.",
                findings: [
                  {
                    path: "src/state.ts",
                    line: 18,
                    message: "A failed D1 write is swallowed, so the caller sees success.",
                    severity: "suggestion",
                    suggestedFix: "Check the result and throw when meta.changes is 0.",
                    agentPrompt: "In src/state.ts around line 18, the D1 write result is ignored..."
                  }
                ]
              })
            }
          }
        ]
      })
  });

  assert.deepEqual(result.findings[0], {
    path: "src/state.ts",
    line: 18,
    message: "A failed D1 write is swallowed, so the caller sees success.",
    severity: "suggestion",
    suggestedFix: "Check the result and throw when meta.changes is 0.",
    agentPrompt: "In src/state.ts around line 18, the D1 write result is ignored..."
  });
});

test("fails closed on inconsistent or non-JSON model output", async () => {
  await assert.rejects(
    reviewPullRequest({
      provider,
      input,
      fetcher: async () =>
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  scope: "out_of_scope",
                  verdict: "clean",
                  summary: "Unrelated change.",
                  findings: []
                })
              }
            }
          ]
        })
    }),
    /inconsistent out-of-scope/
  );

  await assert.rejects(
    reviewPullRequest({
      provider,
      input,
      fetcher: async () =>
        Response.json({ choices: [{ message: { content: "Looks good" } }] })
    }),
    /did not contain valid JSON/
  );
});

test("surfaces provider failures without exposing its API key", async () => {
  await assert.rejects(
    reviewPullRequest({
      provider,
      input,
      fetcher: async () =>
        Response.json(
          { error: { message: "Model is unavailable" } },
          { status: 503 }
        )
    }),
    (error) => {
      assert.equal(error instanceof AiProviderError, true);
      assert.equal(error.status, 503);
      assert.equal(error.message.includes(provider.apiKey), false);
      assert.match(error.message, /Model is unavailable/);
      return true;
    }
  );
});

test("surfaces provider timeouts as a bounded review failure", async () => {
  await assert.rejects(
    reviewPullRequest({
      provider,
      input,
      fetcher: async () => {
        throw new DOMException("timed out", "TimeoutError");
      }
    }),
    (error) => {
      assert.equal(error instanceof AiProviderError, true);
      assert.equal(error.status, 408);
      assert.match(error.message, /timed out/);
      return true;
    }
  );
});

test("rejects review input that is too large before calling the provider", async () => {
  let calls = 0;

  await assert.rejects(
    reviewPullRequest({
      provider,
      input: { ...input, diff: "x".repeat(170_000) },
      fetcher: async () => {
        calls += 1;
        return Response.json({});
      }
    }),
    /input exceeded the size limit/
  );
  assert.equal(calls, 0);
});
