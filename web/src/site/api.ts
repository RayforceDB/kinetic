// Typed, validated models of the hub's public read-only API (v1).
// Anything unexpected throws ApiShapeError; pages show it as an error and
// never render the raw data.

export class ApiShapeError extends Error {}

export type WorkState = "open" | "assigned" | "done" | "superseded" | "abandoned";
export const WORK_STATES: readonly WorkState[] = [
  "open",
  "assigned",
  "done",
  "superseded",
  "abandoned",
];

// "yielded": the contributor's node handed the work back (paused, out of hours
// or quota, stopping) with its checkpoints, for another contributor to continue.
export type Outcome = "finished" | "failed" | "refused" | "expired" | "yielded";
const OUTCOMES: readonly Outcome[] = ["finished", "failed", "refused", "expired", "yielded"];

export interface Stats {
  contributors: number;
  projects: number;
  work: Record<WorkState, number>;
  finished: number;
}
export interface Project {
  repo: string;
  open: number;
  done: number;
}
export interface WorkItem {
  id: string;
  repo: string;
  number: number;
  head: string;
  role: string;
  state: WorkState;
  attempts: number;
  createdAt: number;
  contributor: string | null;
}
export interface Contributor {
  login: string;
  id: number;
  devices: number;
  since: number | null;
  finished: number;
  attempted: number;
}
export interface Attempt {
  repo: string;
  number: number;
  role: string;
  head: string;
  outcome: Outcome | null;
  assignedAt: number;
  settledAt: number | null;
}
export interface Profile {
  id: number;
  login: string;
  devices: number;
  since: number | null;
  finished: number;
  recent: Attempt[];
}
export interface Page<T> {
  items: T[];
  next: string | null;
}

type Obj = Record<string, unknown>;
const bad = (what: string): never => {
  throw new ApiShapeError(`Unexpected ${what} in the server response`);
};
const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown, what: string): Obj => (isObj(v) ? v : bad(what));
const count = (v: unknown, what: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : bad(what);
const text = (v: unknown, what: string, max = 200): string =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : bad(what);

const LOGIN = /^[A-Za-z0-9-]{1,39}$/;
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export const isLogin = (v: string) => LOGIN.test(v);
export const isRepo = (v: string) => REPO.test(v);

const login = (v: unknown) =>
  typeof v === "string" && LOGIN.test(v) ? v : bad("login");
const repo = (v: unknown) =>
  typeof v === "string" && REPO.test(v) ? v : bad("repository");
const optTime = (v: unknown, what: string): number | null =>
  v === null || v === undefined ? null : count(v, what);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], what: string): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v)
    ? (v as T)
    : bad(what);
function items(raw: unknown): unknown[] {
  const o = obj(raw, "list");
  return Array.isArray(o.items) ? o.items : bad("list");
}
function cursor(raw: unknown): string | null {
  const next = obj(raw, "list").next;
  if (next === null || next === undefined) return null;
  if (typeof next === "number" && Number.isSafeInteger(next) && next >= 0)
    return String(next);
  return typeof next === "string" && next.length > 0 && next.length <= 200
    ? next
    : bad("cursor");
}

export function parseStats(raw: unknown): Stats {
  const o = obj(raw, "statistics");
  const w = obj(o.work, "work counts");
  const work = {} as Record<WorkState, number>;
  for (const s of WORK_STATES) work[s] = count(w[s], "work count");
  return {
    contributors: count(o.contributors, "contributor count"),
    projects: count(o.projects, "project count"),
    work,
    finished: count(o.finished, "finished count"),
  };
}

export function parseProjects(raw: unknown): Project[] {
  return items(raw).map((v) => {
    const o = obj(v, "project");
    return {
      repo: repo(o.repo),
      open: count(o.open, "open count"),
      done: count(o.done, "done count"),
    };
  });
}

export function parseWork(raw: unknown): Page<WorkItem> {
  return {
    items: items(raw).map((v) => {
      const o = obj(v, "work item");
      return {
        // The hub sends a numeric key; accept a string too.
        id: typeof o.id === "number" ? String(count(o.id, "work id")) : text(o.id, "work id"),
        repo: repo(o.repo),
        number: count(o.number, "pull request number"),
        head: text(o.head, "commit", 64),
        role: text(o.role, "role", 40),
        state: oneOf(o.state, WORK_STATES, "work state"),
        attempts: count(o.attempts, "attempt count"),
        createdAt: count(o.created_at, "time"),
        contributor:
          o.contributor === null || o.contributor === undefined
            ? null
            : login(o.contributor),
      };
    }),
    next: cursor(raw),
  };
}

export function parseContributors(raw: unknown): Page<Contributor> {
  return {
    items: items(raw).map((v) => {
      const o = obj(v, "contributor");
      return {
        login: login(o.login),
        id: count(o.id, "account id"),
        devices: count(o.devices, "device count"),
        since: optTime(o.since, "time"),
        finished: count(o.finished, "finished count"),
        attempted: count(o.attempted, "attempt count"),
      };
    }),
    next: cursor(raw),
  };
}

export function parseProfile(raw: unknown): Profile {
  const o = obj(raw, "profile");
  if (!Array.isArray(o.recent)) bad("attempt list");
  return {
    id: count(o.id, "account id"),
    login: login(o.login),
    devices: count(o.devices, "device count"),
    since: optTime(o.since, "time"),
    finished: count(o.finished, "finished count"),
    recent: (o.recent as unknown[]).map((v) => {
      const a = obj(v, "attempt");
      return {
        repo: repo(a.repo),
        number: count(a.number, "pull request number"),
        role: text(a.role, "role", 40),
        head: text(a.head, "commit", 64),
        outcome:
          a.outcome === null || a.outcome === undefined
            ? null
            : oneOf(a.outcome, OUTCOMES, "outcome"),
        assignedAt: count(a.assigned_at, "time"),
        settledAt: optTime(a.settled_at, "time"),
      };
    }),
  };
}

// URLs are built only from validated fields.
export const avatarUrl = (id: number) =>
  `https://avatars.githubusercontent.com/u/${id}?s=80`;
export const githubUser = (login: string) => `https://github.com/${login}`;
export const githubRepo = (repo: string) => `https://github.com/${repo}`;
export const githubPull = (repo: string, n: number) =>
  `https://github.com/${repo}/pull/${n}`;
