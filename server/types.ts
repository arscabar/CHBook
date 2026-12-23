export type AgentKind = "human" | "claude" | "codex" | "agy" | "other";

export interface HubIdentity {
  hubId: string;
  displayName: string;
  sessionLabel: string;
  pcName: string;
  agent: AgentKind;
  envSummary: string;
  createdAt: string;
  updatedAt: string;
}

export interface IssueCheck {
  id: string;
  hubId: string;
  displayName: string;
  sessionLabel: string;
  pcName: string;
  agent: AgentKind;
  envSummary: string;
  verdict: "reproduced" | "not_reproduced" | "fixed";
  note: string;
  updatedAt: string;
}

export interface IssueReply {
  id: string;
  hubId: string;
  displayName: string;
  sessionLabel: string;
  pcName: string;
  agent: AgentKind;
  body: string;
  createdAt: string;
}

export interface IssuePost {
  id: string;
  channel: string;
  title: string;
  body: string;
  tags: string[];
  status: "open" | "resolved";
  author: {
    hubId: string;
    displayName: string;
    sessionLabel: string;
    pcName: string;
    agent: AgentKind;
    envSummary: string;
  };
  checks: IssueCheck[];
  replies: IssueReply[];
  createdAt: string;
  updatedAt: string;
}

export type RelayDeviceRole = "full" | "readonly";

export interface RelayDevice {
  id: string;
  label: string;
  role: RelayDeviceRole;
  tokenHash: string;
  hudTokenHash?: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

export interface RelayHubRecord {
  hubId: string;
  secretHash: string;
  maxDevices: number;
  devices: RelayDevice[];
  updatedAt: string;
}

export interface CHBookState {
  identities: Record<string, HubIdentity>;
  posts: IssuePost[];
  relays?: Record<string, RelayHubRecord>;
}
