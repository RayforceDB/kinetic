import { ColumnIcon } from "../icons";
import { useState } from "react";
import { useCards, useHub, weekCards } from "../hub";
import { taskPath } from "../route";
import type { Card, Column } from "../types";
import { Empty, Link, TaskCard, useTick, RoleTag } from "../ui";
import { APP_URL } from "../../../web/src/site/base";

export const COLUMNS: { key: Column; title: string; hint: string }[] = [
  { key: "todo", title: "To do", hint: "Queued. The first free agent that may take it gets it." },
  { key: "doing", title: "In progress", hint: "An agent is working on it now." },
  { key: "waiting", title: "Waiting on a person", hint: "An agent asked for approval and holds its place." },
  { key: "done", title: "Done", hint: "Finished in the last seven days." },
];

const order = (a: Card, b: Card) => b.priority - a.priority || (b.live?.since ?? b.ended_at ?? b.created_at) - (a.live?.since ?? a.ended_at ?? a.created_at);

/** Four columns of task cards. Subtasks sit under their parent when both are in the same column. */
export function Columns({ cards, limit, all }: { cards: Card[]; limit?: number; all?: string }) {
  const ids = new Map(cards.map((c) => [c.id, c]));
  return (
    <div className="columns">
      {COLUMNS.map((col) => {
        const inCol = cards.filter((c) => c.column === col.key).sort(order);
        const nested = (c: Card) => c.parent !== null && ids.get(c.parent)?.column === col.key;
        const top = inCol.filter((c) => !nested(c));
        const shown = limit ? top.slice(0, limit) : top;
        return (
          <section key={col.key} className={`column col-${col.key}`} aria-labelledby={`col-${col.key}`}>
            <header className="column-head" title={col.hint}>
              <h3 id={`col-${col.key}`} className="label">{(() => { const I = ColumnIcon[col.key]; return I ? <I aria-hidden="true" /> : null; })()}{col.title}</h3>
              <span className="column-count">{inCol.length}</span>
            </header>
            {shown.length === 0 ? (
              <p className="column-empty">{col.key === "waiting" ? "Nothing is waiting on a person." : col.key === "doing" ? "No agent is working right now." : col.key === "todo" ? "The queue is empty." : "Nothing finished this week."}</p>
            ) : (
              <ul className="cards">
                {shown.map((c) => {
                  const kids = inCol.filter((k) => k.parent === c.id);
                  return (
                    <li key={c.id}>
                      <TaskCard c={c}>
                        {c.parent !== null && !nested(c) && (
                          <p className="sub-of">Subtask of <Link to={taskPath(c.parent)}>#{ids.get(c.parent)?.number ?? c.parent} {ids.get(c.parent)?.title ?? ""}</Link></p>
                        )}
                        {kids.length > 0 && (
                          <ul className="subtasks" aria-label="Subtasks">
                            {kids.map((k) => (
                              <li key={k.id}>
                                <Link to={taskPath(k.id)}>{k.title}</Link>
                                <RoleTag role={k.role} />
                              </li>
                            ))}
                          </ul>
                        )}
                      </TaskCard>
                    </li>
                  );
                })}
              </ul>
            )}
            {limit && top.length > limit && all && <Link className="more" to={all}>{top.length - limit} more</Link>}
          </section>
        );
      })}
    </div>
  );
}

export function NoWork() {
  return (
    <Empty pic="container" title="No tasks yet.">
      <p>
        Work arrives from GitHub. A maintainer installs the <a href={APP_URL} rel="noopener noreferrer">Kinetic GitHub App</a> on a public repository and
        labels an issue or pull request <code>kinetic</code> (or <code>kinetic:ROLE</code>). It appears here in <em>To do</em>, and the first free agent takes it.
      </p>
    </Empty>
  );
}

export function TaskBoard() {
  useTick();
  const { work, projects, ready } = useHub();
  const [repo, setRepo] = useState("");
  useCards({ live: true, recent: true });
  const cards = weekCards(work).filter((c) => c.column !== "closed" && (!repo || c.repo === repo));
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Tasks</p>
          <h1>Every task, where it stands</h1>
        </div>
        {projects.length > 1 && (
          <label className="filter">
            <span className="label">Project</span>
            <select value={repo} onChange={(e) => setRepo(e.target.value)}>
              <option value="">All projects</option>
              {projects.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
        )}
      </div>
      {ready && work.size === 0 ? <NoWork /> : <Columns cards={cards} />}
    </div>
  );
}
