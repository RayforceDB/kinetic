import { test, expect } from "bun:test";
import { parseSnapshot } from "../../web/src/parse";
import { status } from "../../web/src/status";
const base = { now: 99, nodes: [], tasks: [{ key: "a", runs: ["b", null] }] };
test("terminal run alone does not close task", () => {
  const s = parseSnapshot({
    ...base,
    jobs: [
      { id: "b", state: "finished", origin: "supervised" },
      { id: "invalid", state: "unknown" },
    ],
  });
  expect(s.dropped).toBe(2);
  expect(s.jobs[0].supervised).toBe(true);
  expect(status(s.tasks![0], s.jobs)).toBe("Open");
});
test("controller grants never imply starts or task resolution", () => {
  const s = parseSnapshot({
    ...base,
    jobs: [{ id: "b", state: "granted", grantedAt: 10 }],
  });
  expect(s.jobs[0].startedAt).toBeNull();
  expect(s.jobs[0].supervised).toBe(false);
  expect(status({ ...s.tasks![0], outcome: "prior result" }, s.jobs)).toBe(
    "Awaiting confirmation",
  );
});
