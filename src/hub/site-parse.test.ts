import { test, expect } from "bun:test";
import {
  ApiShapeError,
  avatarUrl,
  githubPull,
  parseContributors,
  parseProfile,
  parseProjects,
  parseStats,
  parseWork,
} from "../../web/src/site/api";

const work = { open: 1, assigned: 0, done: 2, superseded: 0, abandoned: 0 };
const item = {
  id: "k1", repo: "octo/project", number: 7, head: "a".repeat(40), role: "review",
  state: "done", attempts: 1, created_at: 1000, contributor: "alice",
};

test("stats parse and reject missing or negative counts", () => {
  expect(parseStats({ contributors: 2, projects: 1, work, finished: 2 }).work.done).toBe(2);
  expect(() => parseStats({ contributors: 2, projects: 1, work: { ...work, open: -1 }, finished: 0 })).toThrow(ApiShapeError);
  expect(() => parseStats({ contributors: 2, projects: 1, finished: 0 })).toThrow(ApiShapeError);
  expect(() => parseStats(null)).toThrow(ApiShapeError);
  expect(() => parseStats({ contributors: "2", projects: 1, work, finished: 0 })).toThrow(ApiShapeError);
});

test("projects require valid repository names", () => {
  expect(parseProjects({ items: [{ repo: "octo/project", open: 1, done: 0 }] })).toHaveLength(1);
  expect(() => parseProjects({ items: [{ repo: "../x", open: 0, done: 0 }] })).toThrow(ApiShapeError);
  expect(() => parseProjects({})).toThrow(ApiShapeError);
});

test("work pages keep cursors as strings and allow no contributor", () => {
  const p = parseWork({ items: [item, { ...item, id: "k2", contributor: null }], next: "k2" });
  expect(p.next).toBe("k2");
  expect(p.items[1]!.contributor).toBeNull();
  expect(p.items[0]!.createdAt).toBe(1000);
  expect(parseWork({ items: [], next: null }).next).toBeNull();
  // The hub's work IDs are numbers.
  expect(parseWork({ items: [{ ...item, id: 7 }], next: 7 }).items[0]!.id).toBe("7");
  expect(() => parseWork({ items: [{ ...item, id: -1 }], next: null })).toThrow(ApiShapeError);
  expect(parseContributors({ items: [], next: 50 }).next).toBe("50");
});

test("work rejects unknown states and hostile logins", () => {
  expect(() => parseWork({ items: [{ ...item, state: "weird" }], next: null })).toThrow(ApiShapeError);
  expect(() => parseWork({ items: [{ ...item, contributor: "a/b\"><x" }], next: null })).toThrow(ApiShapeError);
  expect(() => parseWork({ items: [{ ...item, number: 1.5 }], next: null })).toThrow(ApiShapeError);
  expect(() => parseWork({ items: "no", next: null })).toThrow(ApiShapeError);
  expect(() => parseWork({ items: [], next: {} })).toThrow(ApiShapeError);
});

test("contributors and profiles parse", () => {
  const c = { login: "alice", id: 1, devices: 2, since: 5, finished: 3, attempted: 4 };
  expect(parseContributors({ items: [c], next: null }).items[0]!.login).toBe("alice");
  expect(() => parseContributors({ items: [{ ...c, id: "1" }], next: null })).toThrow(ApiShapeError);
  const profile = parseProfile({
    id: 1, login: "alice", devices: 1, since: null, finished: 1,
    recent: [{ repo: "octo/project", number: 1, role: "review", head: "b".repeat(40), outcome: null, assigned_at: 1, settled_at: null }],
  });
  expect(profile.since).toBeNull();
  expect(profile.recent[0]!.outcome).toBeNull();
  // Hubs with checkpoints add fields and the yielded outcome.
  expect(parseProfile({ id: 1, login: "alice", devices: 1, since: 1, finished: 0, steps: 2, credited: 1,
    recent: [{ repo: "octo/project", number: 1, role: "review", head: "b".repeat(40), outcome: "yielded", assigned_at: 1, settled_at: 2, steps: 2, reason: "paused" }] }).recent[0]!.outcome).toBe("yielded");
  expect(() => parseProfile({ id: 1, login: "alice", devices: 1, since: 1, finished: 1, recent: [{ repo: "octo/project", number: 1, role: "r", head: "h", outcome: "won", assigned_at: 1 }] })).toThrow(ApiShapeError);
});

test("external URLs are built only from validated parts", () => {
  expect(avatarUrl(42)).toBe("https://avatars.githubusercontent.com/u/42?s=80");
  expect(githubPull("octo/project", 7)).toBe("https://github.com/octo/project/pull/7");
});
