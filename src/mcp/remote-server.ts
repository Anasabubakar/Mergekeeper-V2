import { createHash } from "node:crypto";

const MAX_REMOTE_MCP_URL_LENGTH = 2048;
const REMOTE_MCP_ID_HEX_LENGTH = 20;

export interface RemoteMcpServerConfig {
  id: string;
  label: string;
  url: string;
}

export function parseRemoteMcpServerUrl(value: string): RemoteMcpServerConfig {
  const normalizedInput = value.trim();

  if (normalizedInput.length === 0 || normalizedInput.length > MAX_REMOTE_MCP_URL_LENGTH) {
    throw new TypeError("Remote MCP URL must be between 1 and 2048 characters");
  }

  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    throw new TypeError("Remote MCP URL must be a valid absolute URL");
  }

  if (parsed.protocol !== "https:") {
    throw new TypeError("Remote MCP URL must use HTTPS");
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new TypeError("Remote MCP URL must not contain credentials");
  }

  if (parsed.hash.length > 0) {
    throw new TypeError("Remote MCP URL must not contain a fragment");
  }

  const url = parsed.toString();
  return {
    id: remoteMcpServerId(url),
    label: parsed.hostname,
    url
  };
}

export function parseConnectedMcpJson(value: string): RemoteMcpServerConfig[] {
  let parsed: unknown;

  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError("Connected MCP configuration is not valid JSON");
  }

  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new TypeError("Connected MCP configuration must be an array of URLs");
  }

  const servers = parsed.map((url) => parseRemoteMcpServerUrl(url));
  const ids = new Set<string>();

  for (const server of servers) {
    if (ids.has(server.id)) {
      throw new TypeError("Connected MCP configuration must not contain duplicate URLs");
    }
    ids.add(server.id);
  }

  return servers;
}

export function serializeConnectedMcpServers(servers: RemoteMcpServerConfig[]): string {
  const normalized = servers.map((server) => parseRemoteMcpServerUrl(server.url));
  return JSON.stringify(normalized.map((server) => server.url));
}

export function remoteMcpServerId(url: string): string {
  const digest = createHash("sha256").update(url, "utf8").digest("hex");
  return `remote-${digest.slice(0, REMOTE_MCP_ID_HEX_LENGTH)}`;
}
