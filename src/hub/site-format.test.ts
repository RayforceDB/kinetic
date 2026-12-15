import { test, expect } from "bun:test";
import { finishRate, num, parseRoute, plural, profileHash, relativeTime, shortSha, workHash } from "../../web/src/site/format";

const NOW = Date.UTC(2026, 0, 10, 12);

test("relative times pick a sensible unit", () => {
  expect(relativeTime(NOW - 10_000, NOW)).toBe("just now");
  expect(relativeTime(NOW + 10_000, NOW)).toBe("just now");
  expect(relativeTime(NOW - 5 * 60_000, NOW)).toBe("5 minutes ago");
  expect(relativeTime(NOW - 3 * 3_600_000, NOW)).toBe("3 hours ago");
  expect(relativeTime(NOW - 86_400_000, NOW)).toBe("yesterday");
  expect(relativeTime(NOW - 3 * 86_400_000, NOW)).toBe("3 days ago");
  expect(relativeTime(NOW + 2 * 3_600_000, NOW)).toBe("in 2 hours");
  expect(relativeTime(NOW - 800 * 86_400_000, NOW)).toBe("2 years ago");
});

test("numbers, plurals and hashes", () => {
  expect(num(1234567)).toBe(new Intl.NumberFormat().format(1234567));
  expect(plural(1, "review")).toBe("1 review");
  expect(plural(2, "review")).toBe("2 reviews");
  expect(shortSha("0123456789abcdef")).toBe("0123456");
  expect(finishRate(3, 4)).toBe(75);
  expect(finishRate(0, 0)).toBeNull();
  expect(finishRate(9, 4)).toBe(100);
  expect(workHash("done", "octo/project")).toBe("#/work?state=done&repo=octo%2Fproject");
  expect(workHash()).toBe("#/work");
  expect(profileHash("a b")).toBe("#/u/a%20b");
});

test("hash routes", () => {
  expect(parseRoute("")).toEqual({ page: "overview" });
  expect(parseRoute("#/")).toEqual({ page: "overview" });
  expect(parseRoute("#/projects")).toEqual({ page: "projects" });
  expect(parseRoute("#/contributors")).toEqual({ page: "contributors" });
  expect(parseRoute("#/work")).toEqual({ page: "work" });
  expect(parseRoute("#/work?state=done&repo=octo%2Fproject")).toEqual({ page: "work", state: "done", repo: "octo/project" });
  expect(parseRoute("#/u/alice")).toEqual({ page: "profile", login: "alice" });
  expect(parseRoute("#/u/%E0%A4%A")).toEqual({ page: "missing" });
  expect(parseRoute("#/u")).toEqual({ page: "missing" });
  expect(parseRoute("#/how")).toEqual({ page: "overview", section: "how" });
  expect(parseRoute("#/bring")).toEqual({ page: "overview", section: "bring" });
  expect(parseRoute("#/how/x")).toEqual({ page: "missing" });
  expect(parseRoute("#/nope")).toEqual({ page: "missing" });
  expect(parseRoute("#/projects/x")).toEqual({ page: "missing" });
});
