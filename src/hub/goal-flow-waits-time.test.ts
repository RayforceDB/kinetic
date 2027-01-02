// Time and gating wording of the board's goal-flow-waits.ts, apart from the flow tests (goal-flow-{waits,holds}.test.ts):
// a time that has passed since the flow was read is said as passed, never as lifted; times a Date cannot hold are
// unreadable rather than a throw; a hold is said not to gate the task's start only when the hub sent exactly false.
import { describe, expect, test } from "bun:test";
import type { FlowWait, GoalFlow } from "./goal-flow-contract";
import { conditionLine, flowHolds, flowWaits, holdLines, waitLine } from "../../board/src/goal-flow-waits";

const T = Date.UTC(2030, 0, 1);
const H = 3600_000;
const flow = (o: Record<string, unknown>) => o as unknown as GoalFlow;
const timeWait = (until: unknown, next: unknown = "wait_until") =>
  ({ ref: "time:x", kind: "time", holds: ["task:1"], holds_more: 0, next_action: next, responsible: null, until });
const hold = (o: Record<string, unknown> = {}) => ({ ref: "hold:o/r#7", source: "item:o/r#7", tasks: ["task:1"], tasks_more: 0, stops: "merge",
  gates_task_start: false, conditions: [], conditions_more: 0, release: "hub_when_all_met", ...o });
const PASSED = "Its time 2030-01-01T00:00:00Z has passed; it still held when this was read, and whether it holds now is known only when it is read again";

describe("waitLine and the clock", () => {
  const [w] = flowWaits(flow({ waits: [timeWait(T)] }));

  test("a time still ahead waits until it", () => {
    expect(waitLine(w!, T - 1)).toBe("Waits until 2030-01-01T00:00:00Z");
  });
  test("a time reached or passed since the read is said as passed, not as lifted", () => {
    for (const now of [T, T + 1, T + 27 * H]) {
      const line = waitLine(w!, now);
      expect(line).toBe(PASSED);
      expect(line).not.toMatch(/Waits until|released|lifted|no longer holds/);
    }
  });
  test("the same wait reads differently as the clock moves, with no re-read", () => {
    expect([waitLine(w!, T - H), waitLine(w!, T + H)]).toEqual(["Waits until 2030-01-01T00:00:00Z", PASSED]);
  });
  test("now defaults to Date.now", () => {
    const [past] = flowWaits(flow({ waits: [timeWait(Date.now() - H)] }));
    const [ahead] = flowWaits(flow({ waits: [timeWait(Date.now() + 24 * H)] }));
    expect(waitLine(past!)).toMatch(/^Its time .* has passed;/);
    expect(waitLine(ahead!)).toMatch(/^Waits until /);
  });
  test("questions do not depend on the clock", () => {
    const [q] = flowWaits(flow({ waits: [{ ref: "question:5", kind: "question", holds: [], holds_more: 0, next_action: "answer", responsible: ["lead"], until: null }] }));
    expect(waitLine(q!, 0)).toBe(waitLine(q!, T * 2));
  });
});

describe("times outside a Date's range", () => {
  const unreadable = "A time gate holds it; its time is not readable, so it holds until someone removes it";
  test("the hub's until past ±8.64e15 ms is read as unreadable", () => {
    for (const until of [8.64e15 + 1, -8.64e15 - 1, Number.MAX_SAFE_INTEGER, 1e300]) {
      const ws = flowWaits(flow({ waits: [timeWait(until)] }));
      expect(ws[0]).toMatchObject({ next_action: null, until: null });
      expect(waitLine(ws[0]!)).toBe(unreadable);
    }
  });
  test("the edge of the range is still a time", () => {
    const [w] = flowWaits(flow({ waits: [timeWait(8.64e15)] }));
    expect(waitLine(w!, 0)).toBe("Waits until +275760-09-13T00:00:00Z");
  });
  test("a wait built by hand out of range does not throw", () => {
    const w: FlowWait = { ref: "time:x", kind: "time", holds: [], holds_more: 0, next_action: "wait_until", responsible: null, until: 1e300 };
    expect(() => waitLine(w)).not.toThrow();
    expect(waitLine(w)).toBe(unreadable);
  });
  test("a hold's time condition out of range is a time that cannot be read", () => {
    const [h] = flowHolds(flow({ holds: [hold({ conditions: [{ ref: "time:x", kind: "time", met: false, until: -1e17 }] })] }));
    expect(h!.conditions[0]!.until).toBeNull();
    expect(holdLines(h!, T)[1]).toBe("Waits for a time that cannot be read: not met.");
    expect(() => conditionLine({ ref: "time:x", kind: "time", met: false, until: 1e300 }, T)).not.toThrow();
  });
});

describe("hold conditions and the clock", () => {
  const time = (met: boolean) => ({ ref: "time:x", kind: "time" as const, met, until: T });
  test("not met when read and not yet due", () => {
    expect(conditionLine(time(false), T - 1)).toBe("the time 2030-01-01T00:00:00Z: not met");
  });
  test("not met when read, passed since: said as passed, still the hub's not met", () => {
    expect(conditionLine(time(false), T + H)).toBe("the time 2030-01-01T00:00:00Z: not met when read; that time has passed since");
  });
  test("met as the hub judged it stays met whatever the clock", () => {
    expect(conditionLine(time(true), T - H)).toBe("the time 2030-01-01T00:00:00Z: the time has come");
    expect(conditionLine(time(true), T + H)).toBe("the time 2030-01-01T00:00:00Z: the time has come");
  });
  test("a passed time does not make the hold read as all met or released", () => {
    const [h] = flowHolds(flow({ holds: [hold({ conditions: [time(false)] })] }));
    const lines = holdLines(h!, T + 27 * H);
    expect(lines[1]).toBe("Waits for the time 2030-01-01T00:00:00Z: not met when read; that time has passed since.");
    expect(lines[2]).toBe("The hub releases it by itself once everything it waits for is met.");
    expect(lines.join(" ")).not.toMatch(/Every condition shown is met|has been released|is released/);
  });
  test("holdLines passes now to each condition and defaults to Date.now", () => {
    const [h] = flowHolds(flow({ holds: [hold({ conditions: [{ ref: "time:x", kind: "time", met: false, until: Date.now() - H }] })] }));
    expect(holdLines(h!)[1]).toMatch(/not met when read; that time has passed since\.$/);
    expect(holdLines(h!, 0)[1]).toMatch(/: not met\.$/);
  });
});

describe("gates_task_start", () => {
  const first = (o: Record<string, unknown>) => holdLines(flowHolds(flow({ holds: [hold(o)] }))[0]!, T)[0];
  test("exactly false: the card says it is not a condition for the task to start", () => {
    expect(flowHolds(flow({ holds: [hold()] }))[0]!.gates_task_start).toBe(false);
    expect(first({})).toBe("Its item #7 is held on the hub: it stops the merge through Kinetic. It is not a condition for this task to start.");
  });
  test("true, missing or anything else: not stated either way", () => {
    for (const g of [true, undefined, null, "false", 0]) {
      expect(flowHolds(flow({ holds: [hold({ gates_task_start: g })] }))[0]!.gates_task_start).toBeNull();
      const line = first({ gates_task_start: g });
      expect(line).not.toContain("It is not a condition for this task to start");
      expect(line).toBe("Its item #7 is held on the hub: it stops the merge through Kinetic. Whether it is a condition for this task to start is not said in a form this board reads.");
    }
  });
});
