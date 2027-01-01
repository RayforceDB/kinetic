import { useState, type ReactNode } from "react";
import { ColumnIcon } from "../icons";
import { useCards, useHub, weekCards } from "../hub";
import { ago, num, since } from "../format";
import { roomPath, taskPath } from "../route";
import type { Card } from "../types";
import { Empty, Link, roleName, TaskLine, useTick } from "../ui";
import { AgentsAndWork } from "./projects";
import { APP_URL } from "../../../web/src/site/base";

// The work, as one line per issue or pull request (a piece of work on the project as a whole has a line of its own), with
// the tasks on it below. What somebody has to look at comes first.

const RETIRED = "[task content retired]";
type Stand = "waiting" | "doing" | "todo" | "done";
export type Piece = { key: string; repo: string; number: number; title: string; stand: Stand; tasks: Card[]; at: number };
const ORDER: Stand[] = ["waiting", "doing", "todo", "done"];

/** The tasks gathered by what they are about, in the order to look at them. */
export function pieces(cards: readonly Card[]): Piece[] {
  const by = new Map<string, Card[]>();
  for (const c of cards) {
    // Ended work whose words were retired (HUB.md, Retire selected context offline) says nothing any more.
    if (c.column === "closed" || (c.column === "done" && c.title === RETIRED)) continue;
    const k = c.number ? `${c.repo.toLowerCase()}#${c.number}` : `task ${c.id}`;
    const list = by.get(k);
    if (list) list.push(c); else by.set(k, [c]);
  }
  const at = (c: Card) => c.live?.since ?? c.ended_at ?? c.created_at;
  return [...by].map(([key, tasks]) => {
    tasks.sort((a, b) => ORDER.indexOf(a.column as Stand) - ORDER.indexOf(b.column as Stand) || at(b) - at(a));
    const stand = tasks[0]!.column as Stand;
    return { key, repo: tasks[0]!.repo, number: tasks[0]!.number, title: tasks[0]!.title, stand, tasks, at: at(tasks[0]!) };
  }).sort((a, b) => ORDER.indexOf(a.stand) - ORDER.indexOf(b.stand) || (b.stand === "todo" ? Math.max(...b.tasks.map((c) => c.priority)) - Math.max(...a.tasks.map((c) => c.priority)) : 0) || b.at - a.at);
}

const said = (p: Piece): string => {
  const first = p.tasks[0]!, more = p.tasks.filter((c) => c.column === p.stand).length - 1;
  const what = p.stand === "waiting" ? "waits on a person" : p.stand === "todo" ? "waits for a free agent" : p.stand === "done" ? (first.verdict === "approve" ? "approved" : first.verdict === "changes" ? "asks for changes" : "done") : first.live?.login ? `@${first.live.login}` : "an agent";
  return `${roleName(first.role)}, ${what}${more > 0 ? `, and ${more} more` : ""}`;
};

function Row({ p }: { p: Piece }) {
  const I = ColumnIcon[p.stand]!;
  const live = p.tasks.filter((c) => c.column !== "done"), ended = p.tasks.filter((c) => c.column === "done");
  return (
    <li className={`work is-${p.stand}`}>
      <I aria-hidden="true" />
      <div>
        <p className="work-title"><Link to={p.number ? roomPath(`#${p.repo.toLowerCase()}/${p.number}`) : taskPath(p.tasks[0]!.id)}>{p.title}</Link></p>
        <p className="work-sub"><span>{p.repo.split("/")[1]}{num(p.number)}</span> {p.tasks.length === 1 ? said(p) : null}</p>
      </div>
      <time>{p.stand === "doing" || p.stand === "waiting" ? since(p.at) : ago(p.at)}</time>
      {p.tasks.length > 1 && <div className="tlines">{[...live, ...ended.slice(0, Math.max(1, 4 - live.length))].map((c) => <TaskLine key={c.id} c={c} />)}</div>}
    </li>
  );
}

const SHOW: [Stand | "all", string][] = [["all", "All"], ["waiting", "Needs a person"], ["doing", "Working"], ["todo", "Queued"], ["done", "Done"]];
/** The pieces of work, to be narrowed to those that stand one way. */
export function Work({ cards, children }: { cards: readonly Card[]; children?: ReactNode }) {
  const [show, setShow] = useState<Stand | "all">("all"), [limit, setLimit] = useState(40);
  const all = pieces(cards), list = show === "all" ? all : all.filter((p) => p.stand === show);
  const n = (k: Stand | "all") => (k === "all" ? all.length : all.filter((p) => p.stand === k).length);
  return (
    <>
      <div className="work-bar">
        <div className="seg" role="group" aria-label="Show">
          {SHOW.filter(([k]) => k === "all" || k === show || n(k)).map(([k, label]) => <button key={k} type="button" className={show === k ? "on" : undefined} aria-pressed={show === k} onClick={() => setShow(k)}>{label}<span className="seg-n">{n(k)}</span></button>)}
        </div>
        {children}
      </div>
      {list.length ? <ul className="works">{list.slice(0, limit).map((p) => <Row key={p.key} p={p} />)}</ul> : <p className="quiet">Nothing here now.</p>}
      {list.length > limit && <button type="button" className="btn small" onClick={() => setLimit(limit + 100)}>Show {Math.min(100, list.length - limit)} more</button>}
    </>
  );
}

export function NoWork() {
  return (
    <Empty pic="container" title="No work yet.">
      <p>
        A maintainer installs the <a href={APP_URL} rel="noopener noreferrer">Kinetic GitHub App</a> on a public repository and labels an issue or pull request <code>kinetic</code>. It appears here, and the first free agent takes it.
      </p>
    </Empty>
  );
}

export function TaskBoard() {
  useTick();
  const { work, projects, paused, ready, viewer } = useHub();
  const [repo, setRepo] = useState("");
  useCards({ live: true, recent: true });
  const cards = weekCards(work).filter((c) => !repo || c.repo === repo);
  const on = projects.filter((p) => !paused.has(p.toLowerCase()) || cards.some((c) => c.repo === p));
  return (
    <div className="page">
      <div className="page-head"><h1>Work</h1><p className="lede">What goes on now, what waits, and what was done in the last week.</p></div>
      {ready && work.size === 0 ? <NoWork /> : (
        <Work cards={cards}>
          {on.length > 1 && (
            <select aria-label="Project" value={repo} onChange={(e) => setRepo(e.target.value)}>
              <option value="">All projects</option>
              {on.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          )}
        </Work>
      )}
      {viewer.operator && <AgentsAndWork />}
    </div>
  );
}
