import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { callWhenLive } from "./hub";
import type { ContextEntry, TaskBrief, TaskDetail } from "./types";

// What a task was given with (HUB.md, Instructions and context): why, who opened it, its scope and the
// work its instructions refer to. Private like the task's thread: operators, the project's maintainers
// and the people whose agents worked on it see it.

const ORIGIN: Record<string, string> = {
  lead: "the lead", operator: "an operator", maintainer: "a maintainer on the board", rule: "a rule of the project", "label-legacy": "a kinetic label (before 1.5)",
};

export function Brief({ brief }: { brief: TaskBrief | null }) {
  if (!brief || (!brief.why && !brief.origin && !brief.scope)) return null;
  return (
    <dl className="brief">
      {brief.why && <div><dt>Why</dt><dd>{brief.why}</dd></div>}
      {brief.origin && <div><dt>Given by</dt><dd>{ORIGIN[brief.origin] ?? brief.origin}</dd></div>}
      {brief.scope && <div><dt>Scope</dt><dd>{brief.scope === "partial" ? "partial: its pull request will not close the issue" : "fix: meant to resolve the issue"}</dd></div>}
    </dl>
  );
}

export function ContextList({ context }: { context: ContextEntry[] }) {
  return (
    <div className="context-list">
      <p className="label">Context · {context.length}</p>
      <ul className="plain-list">
        {context.map((c, i) => (
          <li key={i} className="context-entry">
            <p><strong>{c.ref}</strong>: {c.title}{c.url ? <> <a href={c.url} rel="noopener noreferrer"><ExternalLink aria-hidden="true" className="ic" /></a></> : null}</p>
            {c.note && <p className="muted small">{c.note}</p>}
            <pre className="prompt-view context-text">{c.text}</pre>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A topic's brief in an item's room, read when it is opened: the task's instructions, why and context. */
export function TopicBrief({ task }: { task: number }) {
  const [d, setD] = useState<TaskDetail | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let off = false;
    callWhenLive<TaskDetail>("task.get", { task: String(task) }).then((r) => !off && setD(r), () => !off && setFailed(true));
    return () => { off = true; };
  }, [task]);
  if (failed) return <p className="muted small topic-brief">The hub did not answer.</p>;
  if (!d) return <p className="muted small topic-brief" aria-busy="true">Reading the task...</p>;
  if (d.instructions === null) return <p className="muted small topic-brief">The task's instructions are private: the project's maintainers and the hub's operators see them.</p>;
  const b = d.brief ?? null;
  if (!d.instructions && !b?.why && !b?.context.length && !b?.scope) return <p className="muted small topic-brief">Given without instructions: the agent follows its role.</p>;
  return (
    <div className="topic-brief">
      <Brief brief={b} />
      {d.instructions ? <pre className="prompt-view instr-view">{d.instructions}</pre> : null}
      {b?.context.length ? <ContextList context={b.context} /> : null}
    </div>
  );
}
