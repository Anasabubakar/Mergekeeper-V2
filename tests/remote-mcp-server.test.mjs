import assert from "node:assert/strict";
import test from "node:test";

import {
  parseConnectedMcpJson,
  parseRemoteMcpServerUrl,
  serializeConnectedMcpServers
} from "../src/mcp/remote-server.ts";

test("normalizes an HTTPS remote MCP URL and derives its label and stable ID", () => {
  const server = parseRemoteMcpServerUrl(" https://mcp.example.com/tools ");

  assert.equal(server.url, "https://mcp.example.com/tools");
  assert.equal(server.label, "mcp.example.com");
  assert.match(server.id, /^remote-[a-f0-9]{20}$/);
  assert.deepEqual(parseRemoteMcpServerUrl(server.url), server);
});

test("rejects insecure remote MCP URLs and embedded credentials", () => {
  assert.throws(() => parseRemoteMcpServerUrl("http://mcp.example.com"), /HTTPS/);
  assert.throws(
    () => parseRemoteMcpServerUrl("https://token@mcp.example.com"),
    /must not contain credentials/
  );
});

test("stores connected MCP configuration as URL strings only", () => {
  const servers = parseConnectedMcpJson(
    '["https://mcp.example.com/tools","https://notion.example.com/mcp"]'
  );

  assert.equal(
    serializeConnectedMcpServers(servers),
    '["https://mcp.example.com/tools","https://notion.example.com/mcp"]'
  );
  assert.throws(
    () => parseConnectedMcpJson('["https://mcp.example.com/tools","https://mcp.example.com/tools"]'),
    /duplicate URLs/
  );
});
