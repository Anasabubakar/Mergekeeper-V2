import type { RepositoryAgent } from "./repository-agent.ts";
import { repositoryAgentInstanceName } from "./repository-agent-config.ts";

export function getRepositoryAgentStub(
  namespace: DurableObjectNamespace,
  maintainerId: number,
  repositoryId: number
): DurableObjectStub<RepositoryAgent> {
  const instanceName = repositoryAgentInstanceName(maintainerId, repositoryId);
  return namespace.get(namespace.idFromName(instanceName)) as DurableObjectStub<RepositoryAgent>;
}

export function getRepositoryAgentStubByName(
  namespace: DurableObjectNamespace,
  instanceName: string
): DurableObjectStub<RepositoryAgent> {
  if (!/^repo-[a-f0-9]{24}$/.test(instanceName)) {
    throw new TypeError("Repository agent instance name is invalid");
  }

  return namespace.get(namespace.idFromName(instanceName)) as DurableObjectStub<RepositoryAgent>;
}
