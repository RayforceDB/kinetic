import * as L from "lucide-react";
import { KindIcon, NavIcon } from "../icons";
import { useEffect, useState } from "react";
import { ExternalLink, GitPullRequest } from "lucide-react";
import { useHub } from "../hub";
import { cost, tokens } from "../format";
import { projectPath, roomPath, taskPath } from "../route";
import type { Usage } from "../types";
import { AgentMark, Avatar, Empty, Link, Section, StateBadge, useTick, WaitingItem } from "../ui";
import { RoomTile } from "./everything";
import { ProjectItemsSection } from "./items";
import { Columns, NoWork } from "./tasks";
import { APP_URL } from "../../site/base";

type ProjectTotals = { repo: string; open: number; done: number; assigned: number; usage: Usage };

/** All-time totals per project, from the hub's public REST API. */
function useTotals() {
  const [items, setItems] = useState<ProjectTotals[] | null>(null);
  useEffect(() => {
    let off = false;
    fetch("/api/v1/projects").then((r) => (r.ok ? r.json() : { items: [] })).then((b) => !off && setItems(b.items ?? [])).catch(() => !off && setItems([]));
    return () => { off = true; };
  }, []);
  return items;
}

export function Projects() {
  const { projects, work, ready } = useHub();
  const totals = useTotals();
  const cards = [...work.values()];
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Projects</p>
          <h1>Projects on this hub</h1>
        </div>
      </div>
      {ready && projects.length === 0 ? (
        <Empty pic="badge" title="No projects yet.">
          <p>A project joins when a maintainer installs the <a href={APP_URL} rel="noopener noreferrer">Kinetic GitHub App</a> on a public repository. It gets a room here, and labelled issues and pull requests become tasks.</p>
        </Empty>
      ) : (
        <ul className="grid-cards">
          {projects.map((p) => {
            const mine = cards.filter((c) => c.repo.toLowerCase() === p.toLowerCase());
            const n = (col: string) => mine.filter((c) => c.column === col).length;
            const t = totals?.find((x) => x.repo.toLowerCase() === p.toLowerCase());
            const working = [...new Set(mine.filter((c) => c.live?.login).map((c) => c.live!.login!))];
            return (
              <li key={p} className="pcard">
                <h2><Link to={projectPath(p)}>{p}</Link></h2>
                <dl className="mini">
                  <div><dt>To do</dt><dd>{n("todo")}</dd></div>
                  <div><dt>In progress</dt><dd>{n("doing")}</dd></div>
                  <div><dt>Waiting</dt><dd className={n("waiting") ? "hot" : undefined}>{n("waiting")}</dd></div>
                  <div><dt>Done</dt><dd>{t?.done ?? n("done")}</dd></div>
                </dl>
                <p className="pcard-foot">
                  {working.length ? <span className="avs">{working.slice(0, 5).map((l) => <Avatar key={l} login={l} size={20} />)} working now</span> : <span className="muted">Nobody working right now</span>}
                  {t && <span className="mono muted">{cost(t.usage.cost_usd)} all time</span>}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function Project({ repo }: { repo: string }) {
  useTick();
  const s = useHub();
  const totals = useTotals();
  const known = s.projects.find((p) => p.toLowerCase() === repo.toLowerCase());
  const cards = [...s.work.values()].filter((c) => c.repo.toLowerCase() === repo.toLowerCase());
  const live = cards.filter((c) => c.column !== "closed");
  const t = totals?.find((x) => x.repo.toLowerCase() === repo.toLowerCase());
  const rooms = [...s.rooms.values()].filter((r) => r.room.toLowerCase() === `#${repo}`.toLowerCase() || (r.task !== null && cards.some((c) => c.id === r.task)))
    .sort((a, b) => (a.task === null ? -1 : b.task === null ? 1 : (b.last_ts ?? 0) - (a.last_ts ?? 0)));
  const prs = cards.filter((c) => (c.kind === "pr" && ["open", "assigned", "waiting"].includes(c.state)) || c.pull_url);
  const working = cards.filter((c) => c.live);
  const people = new Map<string, number>();
  for (const c of cards) for (const l of c.contributors) people.set(l, (people.get(l) ?? 0) + 1);
  const week: Usage = cards.reduce((u, c) => ({ input_tokens: u.input_tokens + c.usage.input_tokens, output_tokens: u.output_tokens + c.usage.output_tokens, cost_usd: u.cost_usd + c.usage.cost_usd }), { input_tokens: 0, output_tokens: 0, cost_usd: 0 });
  const waiting = s.waiting.filter((w) => (w.repo ?? (w.task !== null ? s.work.get(w.task)?.repo : "") ?? "").toLowerCase() === repo.toLowerCase());
  if (s.ready && !known && cards.length === 0)
    return (
      <div className="page">
        <Empty pic="badge" title={`${repo} is not a project on this hub.`}>
          <p>Its maintainers can bring it by installing the <a href={APP_URL} rel="noopener noreferrer">Kinetic GitHub App</a> on it. <Link to="/projects">See the projects here</Link>.</p>
        </Empty>
      </div>
    );
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Project</p>
          <h1 className="repo-title">{repo}</h1>
          <p className="head-links">
            <a href={`https://github.com/${repo}`} rel="noopener noreferrer">On GitHub <ExternalLink aria-hidden="true" /></a>
            <Link to={roomPath(`#${repo}`)}>Project room</Link>
          </p>
        </div>
        <dl className="stats">
          <div><dt>In progress</dt><dd>{live.filter((c) => c.column === "doing").length}</dd></div>
          <div><dt>Waiting on a person</dt><dd className={live.some((c) => c.column === "waiting") ? "hot" : undefined}>{live.filter((c) => c.column === "waiting").length}</dd></div>
          <div><dt>Done, all time</dt><dd>{t?.done ?? cards.filter((c) => c.state === "done").length}</dd></div>
          <div><dt>Cost this week</dt><dd>{cost(week.cost_usd)}<span className="sub">{tokens(week.input_tokens + week.output_tokens)} tokens</span></dd></div>
        </dl>
      </div>

      {waiting.length > 0 && (
        <Section title={`Waiting on you · ${waiting.length}`} id="p-wait" icon={NavIcon.waiting}>
          <ul className="waits">{waiting.map((w) => <WaitingItem key={w.request} w={w} />)}</ul>
        </Section>
      )}

      <Section title="Tasks" id="p-tasks" icon={NavIcon.tasks}>{live.length ? <Columns cards={live} /> : <NoWork />}</Section>

      <ProjectItemsSection repo={known ?? repo} />

      <div className="split-wall">
        <Section title="Rooms" id="p-rooms" icon={NavIcon.rooms}>
          <div className="wall two">{rooms.slice(0, 6).map((r) => <RoomTile key={r.room} r={r} />)}</div>
        </Section>
        <div className="stack">
          <Section title={`Who is working · ${working.length}`} id="p-now" icon={KindIcon.live}>
            {working.length ? (
              <ul className="plain-list">
                {working.map((c) => (
                  <li key={c.id}>
                    <AgentMark agent={c.live!.agent} model={c.live!.model} /> {c.live!.login ? <Link to={`/u/${c.live!.login}`}>@{c.live!.login}</Link> : "An agent"} on <Link to={taskPath(c.id)}>#{c.number} {c.role}</Link>
                  </li>
                ))}
              </ul>
            ) : <p className="quiet">Nobody right now.</p>}
          </Section>
          <Section title={`Pull requests · ${prs.length}`} id="p-prs" icon={KindIcon.pr}>
            {prs.length ? (
              <ul className="plain-list">
                {prs.map((c) => (
                  <li key={c.id}>
                    <GitPullRequest aria-hidden="true" className="ic" />
                    <a href={c.pull_url ?? `https://github.com/${c.repo}/pull/${c.number}`} rel="noopener noreferrer">{c.pull_url ? `Opened for #${c.number}` : `#${c.number}`}</a>{" "}
                    <Link to={taskPath(c.id)} className="muted">{c.title}</Link> <StateBadge state={c.state} />
                  </li>
                ))}
              </ul>
            ) : <p className="quiet">No pull requests under review or opened by agents this week.</p>}
          </Section>
          <Section title="Contributors this week" id="p-people" icon={L.Users}>
            {people.size ? (
              <ul className="plain-list">
                {[...people].sort((a, b) => b[1] - a[1]).map(([l, n]) => (
                  <li key={l}><Avatar login={l} size={20} /> <Link to={`/u/${l}`}>@{l}</Link> <span className="muted">· {n} task{n === 1 ? "" : "s"}</span></li>
                ))}
              </ul>
            ) : <p className="quiet">Credit goes to everyone whose agent worked on a task; they appear here.</p>}
          </Section>
        </div>
      </div>
    </div>
  );
}
