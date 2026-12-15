// Display helpers for the public site. Pure and locale-aware via Intl.

const numberFmt = new Intl.NumberFormat();
export const num = (n: number): string => numberFmt.format(n);

const rel = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31_536_000_000],
  ["month", 2_592_000_000],
  ["week", 604_800_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "3 hours ago", "yesterday", "in 5 minutes"; times under a minute read "just now". */
export function relativeTime(ms: number, now: number): string {
  const diff = ms - now;
  for (const [unit, size] of UNITS) {
    if (Math.abs(diff) >= size) return rel.format(Math.trunc(diff / size), unit);
  }
  return "just now";
}

const full = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** Exact local time for title attributes. */
export const exactTime = (ms: number): string => full.format(new Date(ms));
export const dayOnly = (ms: number): string => day.format(new Date(ms));
export const isoTime = (ms: number): string => new Date(ms).toISOString();

export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${num(n)} ${n === 1 ? one : many}`;

export const shortSha = (sha: string): string => sha.slice(0, 7);

/** Share of attempts that finished, as a whole percent; null when nothing was attempted. */
export function finishRate(finished: number, attempted: number): number | null {
  return attempted > 0 ? Math.round((Math.min(finished, attempted) / attempted) * 100) : null;
}

/** Sections of the home page that links can jump to: #/how, #/give, ... */
export const SECTIONS = ["how", "handoff", "guarantees", "fairness", "safety", "api", "oss", "give", "bring", "live", "hubs"] as const;
export type Section = (typeof SECTIONS)[number];

export interface Route {
  page: "overview" | "projects" | "work" | "contributors" | "profile" | "missing";
  section?: Section;
  login?: string;
  state?: string;
  repo?: string;
}

/** Parses location.hash: #/, #/how (a home page section), #/projects, #/work?state=&repo=, #/contributors, #/u/login. */
export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, "");
  const [path = "", query = ""] = raw.split("?", 2);
  const parts = path.split("/").filter(Boolean);
  const q = new URLSearchParams(query);
  if (parts.length === 0) return { page: "overview" };
  const [head, arg] = parts;
  if (parts.length === 1 && (SECTIONS as readonly string[]).includes(head!)) return { page: "overview", section: head as Section };
  if (parts.length === 1 && head === "projects") return { page: "projects" };
  if (parts.length === 1 && head === "contributors") return { page: "contributors" };
  if (parts.length === 1 && head === "work") {
    const route: Route = { page: "work" };
    const state = q.get("state");
    const repo = q.get("repo");
    if (state) route.state = state;
    if (repo) route.repo = repo;
    return route;
  }
  if (parts.length === 2 && head === "u" && arg) {
    try {
      return { page: "profile", login: decodeURIComponent(arg) };
    } catch {
      return { page: "missing" };
    }
  }
  return { page: "missing" };
}

export function workHash(state?: string, repo?: string): string {
  const q = new URLSearchParams();
  if (state) q.set("state", state);
  if (repo) q.set("repo", repo);
  const s = q.toString();
  return `#/work${s ? `?${s}` : ""}`;
}
export const profileHash = (login: string) => `#/u/${encodeURIComponent(login)}`;
