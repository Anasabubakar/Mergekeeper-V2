import { Agent } from "agents";

export interface RepositoryAgentState {
  schemaVersion: 1;
  maintainerId: number | null;
  repositoryId: number | null;
  fullName: string | null;
}

export class RepositoryAgent extends Agent<Env, RepositoryAgentState> {
  static options = { sendIdentityOnConnect: false };

  initialState: RepositoryAgentState = {
    schemaVersion: 1,
    maintainerId: null,
    repositoryId: null,
    fullName: null
  };
}
