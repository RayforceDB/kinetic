import type {
  Job,
  JobState,
  PanelNode,
  Role,
  Snapshot,
  Task,
  Verdict,
} from "./types";

const ROLES: readonly Role[] = ["code", "test", "review", "unknown"];
const STATES: readonly JobState[] = [
  "queued",
  "granted",
  "running",
  "finished",
  "refused",
  "failed",
];
const VERDICTS: readonly Verdict[] = ["pass", "changes", "inconclusive"];

class Invalid extends Error {}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  if (typeof v !== "string" || v.length === 0) throw new Invalid();
  return v;
}

/** Absent fields are treated as unknown so older controllers still render; wrong types are rejected. */
function optStr(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new Invalid();
  return v;
}

function optNum(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Invalid();
  return v;
}

function optTime(v: unknown): number | null {
  const n = optNum(v);
  if (n !== null && n < 0) throw new Invalid();
  return n;
}

function optBool(v: unknown): boolean | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "boolean") throw new Invalid();
  return v;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v))
    throw new Invalid();
  return v as T;
}

function node(raw: unknown): PanelNode {
  if (!isObj(raw)) throw new Invalid();
  return {
    node: str(raw.node),
    seen: optTime(raw.seen),
    provider: optStr(raw.provider) ?? "unknown",
    paused: optBool(raw.paused),
    held: optNum(raw.held),
    limit: optNum(raw.limit),
    available: optNum(raw.available),
  };
}

function job(raw: unknown): Job {
  if (!isObj(raw)) throw new Invalid();
  return {
    id: str(raw.id),
    supervised: raw.origin === "supervised",
    node: optStr(raw.node),
    role:
      typeof raw.role === "string" &&
      (ROLES as readonly string[]).includes(raw.role)
        ? (raw.role as Role)
        : "unknown",
    state: oneOf(raw.state, STATES),
    queuedAt: optTime(raw.queuedAt),
    grantedAt: optTime(raw.grantedAt),
    startedAt: optTime(raw.startedAt),
    endedAt: optTime(raw.endedAt),
    agent: optStr(raw.agent),
    review:
      raw.review === undefined || raw.review === null
        ? null
        : oneOf(raw.review, VERDICTS),
    restartOf: optStr(raw.restartOf),
    reason: optStr(raw.reason),
  };
}

/** Only the key is required; other fields may be null or absent. Bad run entries are dropped individually. */
function task(raw: unknown, drop: () => void): Task {
  if (!isObj(raw)) throw new Invalid();
  const key = str(raw.key);
  const title = optStr(raw.title);
  const description = optStr(raw.description);
  const outcome = optStr(raw.outcome);
  if (raw.runs !== undefined && raw.runs !== null && !Array.isArray(raw.runs))
    throw new Invalid();
  let runs: string[] | null = null;
  if (Array.isArray(raw.runs)) {
    runs = [];
    for (const r of raw.runs) {
      if (typeof r === "string" && r.length > 0) runs.push(r);
      else drop();
    }
  }
  return { key, title, description, outcome, runs };
}

function list<T extends object>(
  raw: unknown[],
  parse: (v: unknown) => T,
  id: (v: T) => string,
  drop: () => void,
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of raw) {
    try {
      const value = parse(item);
      const k = id(value);
      if (seen.has(k)) {
        drop();
        continue;
      }
      seen.add(k);
      out.push(value);
    } catch (e) {
      if (!(e instanceof Invalid)) throw e;
      drop();
    }
  }
  return out;
}

export function parseSnapshot(raw: unknown): Snapshot {
  if (!isObj(raw)) throw new Error("Status response is not an object");
  if (typeof raw.now !== "number" || !Number.isFinite(raw.now))
    throw new Error("Status response has no valid time");
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.jobs))
    throw new Error("Status response is missing nodes or jobs");
  if (raw.tasks !== undefined && !Array.isArray(raw.tasks))
    throw new Error("Status response has malformed tasks");
  let dropped = 0;
  const drop = () => {
    dropped++;
  };
  const nodes = list(raw.nodes, node, (n) => n.node, drop);
  const jobs = list(raw.jobs, job, (j) => j.id, drop);
  const tasks = Array.isArray(raw.tasks)
    ? list(
        raw.tasks,
        (t) => task(t, drop),
        (t) => t.key,
        drop,
      )
    : null;
  return { now: raw.now, nodes, jobs, tasks, dropped };
}
