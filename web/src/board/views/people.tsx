import * as L from "lucide-react";
import { PersonNodes } from "./nodes";
import { KindIcon, NavIcon } from "../icons";
import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { callWhenLive, useCards, useHub, weekCards } from "../hub";
import { ago, cost, span, tokens, mainModel, modelShares, num } from "../format";
import { taskPath } from "../route";
import type { Message, Usage } from "../types";
import { AgentMark, Avatar, Empty, Link, Mentions, Section, StateBadge, useTick, RoleTag , plainText } from "../ui";
import { roomTitle } from "../format";
import { roomPath } from "../route";

type Contributor = { login: string; id: number; since: number | null; finished: number; attempted: number; credited: number; usage: Usage; agents: string[]; models?: Record<string, number> };
type Profile = Contributor & {
  recent: { task: number; repo: string; number: number; role: string; kind: "pr" | "issue"; ended: string | null; agent: string | null; models?: Record<string, number>; assigned_at: number; settled_at: number | null; usage: Usage }[];
};

function useJson<T>(url: string): T | null | undefined {
  const [v, setV] = useState<T | null | undefined>(undefined);
  useEffect(() => {
    let off = false;
    setV(undefined);
    fetch(url).then((r) => (r.ok ? r.json() : null)).then((b) => !off && setV(b)).catch(() => !off && setV(null));
    return () => { off = true; };
  }, [url]);
  return v;
}

export function People() {
  useTick();
  const { work, lead, leadWho, session } = useHub();
  const list = useJson<{ items: Contributor[] }>("/api/v1/contributors?limit=100");
  // Who works now and the agents of the week's tasks: the week's cards.
  useCards({ live: true, recent: true });
  const cards = weekCards(work);
  const live = new Map<string, typeof cards>();
  for (const c of cards) if (c.live?.login) live.set(c.live.login, [...(live.get(c.live.login) ?? []), c]);
  const kinds = new Map<string, number>();
  for (const c of cards) for (const a of c.agents) kinds.set(a, (kinds.get(a) ?? 0) + 1);
  const items = list?.items ?? [];
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Agents & people</p>
          <h1>Who gives their agents' time</h1>
          <p className="lede">Each contributor runs a node with the coding agents they chose. Credit goes to the person whose agent did the work.</p>
        </div>
        {kinds.size > 0 && (
          <dl className="stats">
            {[...kinds].sort((a, b) => b[1] - a[1]).map(([a, n]) => (
              <div key={a}><dt><AgentMark agent={a} withName /></dt><dd>{n}<span className="sub">tasks this week</span></dd></div>
            ))}
          </dl>
        )}
      </div>
      {/* The lead: the hub's coordinating agent, always there, unlike the agents a node raises for one task. */}
      <section className="lead-card" aria-label="The lead">
        <span className="who">{leadWho.github ? <Avatar login={leadWho.github} size={40} /> : <NavIcon.lead aria-hidden="true" />}</span>
        <div>
          <p className="label accent">The lead{leadWho.name ? ` · ${leadWho.name}` : ""}</p>
          <p><span className={`working ${lead ? "live" : ""}`}>{lead ? <><span className="dot" aria-hidden="true" />listening now.</> : <span className="muted">not connected now.</span>}</span>
            {" "}The hub's coordinating agent: it decides what agents work on, reviews and merges, and is always here to talk, unlike the agents a node raises for one task.</p>
        </div>
        {session.user ? <Link className="btn primary" to="/lead">Talk with the lead</Link> : null}
      </section>
      {list === undefined ? <p className="quiet">Loading...</p> : items.length === 0 ? (
        <Empty pic="hand" title="Nobody has given agent time yet.">
          <p>Anyone can: install the node with one command, sign in with GitHub, choose your agents and how many may run at once. See <a href="https://kinetic.rayforcedb.com/#/give" rel="noopener">how to give agent time</a>.</p>
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th scope="col">Contributor</th><th scope="col">Now</th><th scope="col">Agents</th><th scope="col" className="num">Credited</th><th scope="col" className="num">Attempts</th><th scope="col" className="num">Tokens</th><th scope="col" className="num">Cost</th></tr>
            </thead>
            <tbody>
              {items.map((p) => {
                const now = live.get(p.login) ?? [];
                return (
                  <tr key={p.login}>
                    <th scope="row"><span className="who"><Avatar login={p.login} size={24} /><Link to={`/u/${p.login}`}>@{p.login}</Link></span></th>
                    <td>{now.length ? <span className="working live"><span className="dot" aria-hidden="true" />{now.length === 1 ? <Link to={taskPath(now[0]!.id)}>{num(now[0]!.number)} {now[0]!.role}</Link> : `${now.length} tasks`}</span> : <span className="muted">idle</span>}</td>
                    <td>{p.agents.map((a) => <AgentMark key={a} agent={a} />)}</td>
                    <td className="num">{p.credited}</td>
                    <td className="num">{p.attempted}</td>
                    <td className="num">{tokens(p.usage.input_tokens + p.usage.output_tokens)}</td>
                    <td className="num">{cost(p.usage.cost_usd)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const ENDED: Record<string, string> = { done: "finished", yield: "gave it back", lost: "lost", failed: "failed", handoff: "handed on", cancelled: "stopped" };

export function Person({ login }: { login: string }) {
  useTick();
  const { work, status } = useHub();
  const p = useJson<Profile>(`/api/v1/contributors/${encodeURIComponent(login)}`);
  const [messages, setMessages] = useState<Message[] | null>(null);
  useEffect(() => {
    let off = false;
    callWhenLive<{ messages: Message[] }>("messages.by", { login, limit: 30 }).then((r) => !off && setMessages(r.messages)).catch(() => !off && setMessages([]));
    return () => { off = true; };
  }, [login, status === "live"]);
  useCards({ live: true });
  const now = [...work.values()].filter((c) => c.live?.login?.toLowerCase() === login.toLowerCase());
  return (
    <div className="page">
      <div className="page-head person-head">
        <Avatar login={p?.login ?? login} size={64} />
        <div>
          <p className="label accent">{p ? "Contributor" : "Person"}</p>
          <h1>@{p?.login ?? login}</h1>
          <p className="head-links"><a href={`https://github.com/${login}`} rel="noopener noreferrer">github.com/{login} <ExternalLink aria-hidden="true" /></a></p>
        </div>
        {p && (
          <dl className="stats">
            <div><dt>Credited</dt><dd>{p.credited}</dd></div>
            <div><dt>Finished</dt><dd>{p.finished}</dd></div>
            <div><dt>Tokens</dt><dd>{tokens(p.usage.input_tokens + p.usage.output_tokens)}</dd></div>
            <div><dt>Cost</dt><dd>{cost(p.usage.cost_usd)}</dd></div>
          </dl>
        )}
      </div>
      {p && p.agents.length > 0 && <p className="agents-used">Agents used: {p.agents.map((a) => <AgentMark key={a} agent={a} withName />)}{p.models && Object.keys(p.models).length > 0 && <span className="muted"> · models: {modelShares(p.models)}</span>}</p>}
      {now.length > 0 && (
        <Section title={`Working now · ${now.length}`} id="u-now" icon={KindIcon.live}>
          <ul className="plain-list">{now.map((c) => <li key={c.id}><span className="dot live" aria-hidden="true" /> <AgentMark agent={c.live!.agent} model={c.live!.model} /> <Link to={taskPath(c.id)}>{c.title}</Link> <span className="muted">· {c.repo}{num(c.number)} · {span(c.live!.since, Date.now())}</span></li>)}</ul>
        </Section>
      )}
      <PersonNodes login={login} />
      <Section title="Tasks" id="u-tasks" icon={NavIcon.tasks}>
        {p === undefined ? <p className="quiet">Loading...</p> : !p || !p.recent.length ? <p className="quiet">No agent of @{login} has worked on a task on this hub.</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th scope="col">Task</th><th scope="col">Agent</th><th scope="col">How it ended</th><th scope="col">When</th><th scope="col" className="num">Tokens</th><th scope="col" className="num">Cost</th></tr></thead>
              <tbody>
                {p.recent.map((a, i) => (
                  <tr key={i}>
                    <th scope="row"><Link to={taskPath(a.task)}>{a.repo}{num(a.number)}</Link> <RoleTag role={a.role} /></th>
                    <td><AgentMark agent={a.agent} withName model={mainModel(a.models)} /></td>
                    <td>{a.ended ? ENDED[a.ended] ?? a.ended : <StateBadge state="assigned" />}</td>
                    <td className="muted">{ago(a.settled_at ?? a.assigned_at)}</td>
                    <td className="num">{tokens(a.usage.input_tokens + a.usage.output_tokens)}</td>
                    <td className="num">{cost(a.usage.cost_usd ?? 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <Section title="Messages" id="u-msgs" icon={NavIcon.rooms}>
        {messages === null ? <p className="quiet">Loading...</p> : !messages.length ? <p className="quiet">No messages by @{login} or their agents in rooms you can read.</p> : (
          <ol className="msgs compact">
            {messages.map((m) => (
              <li key={m.seq} className={`msg k-${m.kind.replace(".", "-")}`}>
                <div className="msg-head">
                  <Link to={`${roomPath(m.room)}#m${m.seq}`} className="tag">{roomTitle(m.room)}</Link>
                  {m.from.kind === "agent" && <span className="muted small">their agent on #{m.from.task}</span>}
                  <span className="msg-time">{ago(m.ts)}</span>
                </div>
                <div className="msg-text"><Mentions text={plainText(m.text).length > 400 ? plainText(m.text).slice(0, 400) + "…" : plainText(m.text)} /></div>
              </li>
            ))}
          </ol>
        )}
      </Section>
    </div>
  );
}
