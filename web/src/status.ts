import type { Job, Task } from "./types";
export function status(t: Task, jobs: Job[]) {
  const runs = jobs.filter((j) => t.runs?.includes(j.id));
  if (runs.some((j) => j.state === "running")) return "Running";
  if (runs.some((j) => j.state === "granted")) return "Awaiting confirmation";
  if (runs.some((j) => j.state === "queued")) return "Queued";
  if (t.outcome) return "Outcome recorded";
  return "Open";
}
