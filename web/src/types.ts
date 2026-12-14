// Contract for GET /api/status (panel-data.ts `snapshot`, extended with tasks).
// Identifiers are the controller's redacted display ids, never dispatch ids.

export type Role = "code" | "test" | "review" | "unknown";
export type JobState =
  | "queued"
  | "granted"
  | "running"
  | "finished"
  | "refused"
  | "failed";
export type Verdict = "pass" | "changes" | "inconclusive";

export interface PanelNode {
  node: string;
  seen: number | null;
  provider: string;
  paused: boolean | null;
  held: number | null;
  limit: number | null;
  available: number | null;
}

export interface Job {
  supervised: boolean;
  id: string;
  node: string | null;
  role: Role;
  state: JobState;
  queuedAt: number | null;
  grantedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  agent: string | null;
  review: Verdict | null;
  /** Display id of the job this run explicitly restarts. The only source of restart facts. */
  restartOf: string | null;
  reason: string | null;
}

export interface Task {
  key: string;
  /** Any of these may be null when the controller does not know or does not report them. */
  title: string | null;
  description: string | null;
  outcome: string | null;
  /** Job display ids in the controller's order; null when runs are not reported. */
  runs: string[] | null;
}

export interface Snapshot {
  now: number;
  nodes: PanelNode[];
  jobs: Job[];
  /** null when the controller does not report tasks at all. */
  tasks: Task[] | null;
  /** Entries ignored because they did not match the contract. */
  dropped: number;
}
