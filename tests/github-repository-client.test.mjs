import assert from "node:assert/strict";
import test from "node:test";

import {
  GitHubRepositoryApiError,
  listGitHubInstallationRepositories
} from "../src/github/repository-client.ts";

test("lists installation repositories with authenticated bounded pagination", async () => {
  const requests = [];
  const firstPage = Array.from({ length: 100 }, (_, index) => repository(index + 1));
  const result = await listGitHubInstallationRepositories({
    installationToken: "installation-token",
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json({ repositories: requests.length === 1 ? firstPage : [repository(101)] });
    }
  });

  assert.equal(result.length, 101);
  assert.deepEqual(result[0], {
    id: 1,
    owner: "example-org",
    name: "repo-1",
    fullName: "example-org/repo-1"
  });
  assert.equal(new URL(requests[0].url).searchParams.get("per_page"), "100");
  assert.equal(new URL(requests[1].url).searchParams.get("page"), "2");
  assert.equal(requests[0].headers.get("authorization"), "Bearer installation-token");
});

test("surfaces repository API failures without exposing the installation token", async () => {
  const token = "sensitive-installation-token";

  await assert.rejects(
    listGitHubInstallationRepositories({
      installationToken: token,
      fetcher: async () =>
        Response.json(
          { message: "Resource not accessible" },
          { status: 403, headers: { "x-github-request-id": "request-123" } }
        )
    }),
    (error) => {
      assert.ok(error instanceof GitHubRepositoryApiError);
      assert.equal(error.status, 403);
      assert.equal(error.requestId, "request-123");
      assert.equal(error.message.includes(token), false);
      return true;
    }
  );
});

test("rejects malformed or duplicate repository responses", async () => {
  await assert.rejects(
    listGitHubInstallationRepositories({
      installationToken: "token",
      fetcher: async () => Response.json({ repositories: [{ id: 1, name: "repo" }] })
    }),
    /malformed/
  );

  await assert.rejects(
    listGitHubInstallationRepositories({
      installationToken: "token",
      fetcher: async () =>
        Response.json({ repositories: [repository(1), repository(1)] })
    }),
    /duplicate/
  );
});

test("rejects declared oversized responses before buffering", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    }
  });

  await assert.rejects(
    listGitHubInstallationRepositories({
      installationToken: "token",
      fetcher: async () =>
        new Response(body, { headers: { "content-length": String(512 * 1024 + 1) } })
    }),
    /size limit/
  );
  assert.equal(cancelled, true);
});

function repository(id) {
  return {
    id,
    name: `repo-${id}`,
    full_name: `example-org/repo-${id}`,
    owner: { login: "example-org" }
  };
}
