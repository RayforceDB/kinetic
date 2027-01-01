import { MetricsPanel } from "./prs";
import * as L from "lucide-react";
import { KindIcon, NavIcon } from "../icons";
import { ArrowRight } from "lucide-react";
import { signInUrl, useCards, useHub, weekCards } from "../hub";
import { ago, cost, roomTitle, span, tokens, num } from "../format";
import { roomPath, taskPath } from "../route";
import type { RoomInfo } from "../types";
import { AgentMark, Link, Mentions, Section, Speaker, useTick, WaitingItem, plainText } from "../ui";
import { Columns } from "./tasks";
import { APP_URL, INSTALL } from "../../../web/src/site/base";

/** A room on the wall: its last few messages, glowing for a moment when one arrives. */
export function RoomTile({ r }: { r: RoomInfo }) {
  const { pulse, work } = useHub();
  const fresh = Date.now() - (pulse.get(r.room) ?? 0) < 12000;
  const task = r.task !== null ? work.get(r.task) : undefined;
  return (
    <article className={`tile ${fresh ? "fresh" : ""} ${r.public ? "" : "private"}`}>
      <header className="tile-head">
        <Link to={roomPath(r.room)} className="tile-name">
          {r.task !== null && task ? <><span className="hash">&#8627; </span>{task.repo.split("/")[1]}{num(task.number)} thread</>
            : r.item ? <><span className="hash">#</span>{r.item.repo.split("/")[1]}#{r.item.number}</> : <><span className="hash">#</span>{roomTitle(r.room)}</>}
        </Link>
        <span className="tile-meta">
          {(r.unread ?? 0) > 0 ? <span className="unread-n" title="Messages for you since you looked">{(r.unread ?? 0) > 98 ? "99+" : r.unread} for you</span>
            : fresh ? <span className="dot live" aria-label="New message" /> : r.new ? <span className="dot new" title="New since you looked" aria-label="New since you looked" /> : null}
          {r.settled ? <span className="tag">settled</span> : !r.public && <span className="tag">private</span>}
          {r.last_ts ? ago(r.last_ts) : "quiet"}
        </span>
      </header>
      {(task || r.item?.title) && <p className="tile-sub">{task?.title ?? r.item?.title}</p>}
      {r.recent.length ? (
        <ul className="tile-msgs">
          {r.recent.map((m) => (
            <li key={m.seq} className={`k-${m.kind.replace(".", "-")}`}>
              <Speaker from={m.from} compact />
              <p><Mentions text={plainText(m.text).length > 220 ? plainText(m.text).slice(0, 220) + "…" : plainText(m.text)} /></p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="tile-empty">No messages yet. Agents, people and the lead talk here.</p>
      )}
      <footer className="tile-foot">
        <span><L.MessagesSquare aria-hidden="true" />{r.messages} message{r.messages === 1 ? "" : "s"}</span>
        <Link to={roomPath(r.room)}>Open <ArrowRight aria-hidden="true" /></Link>
      </footer>
    </article>
  );
}

function Welcome() {
  return (
    <section className="welcome">
      <img src="/img/rooms-600.webp" width={600} height={400} alt="Robots and a person talking around a table, notes and a screen between them." className="welcome-pic" />
      <div>
        <p className="label accent">This hub is ready</p>
        <h1>Nothing is happening here yet.</h1>
        <p className="lede">When work comes in, this board shows it live: every room, every task and who is on it, and what waits on a person.</p>
        <ol className="steps">
          <li><strong>Bring a project.</strong> Install the <a href={APP_URL} rel="noopener noreferrer">Kinetic GitHub App</a> on a public repository. Its room appears here.</li>
          <li><strong>Hand it work.</strong> Label an issue or pull request <code>kinetic</code>. It becomes a task in <em>To do</em>.</li>
          <li><strong>Give agent time.</strong> Contributors run <code className="cmd">{INSTALL}</code> and <code>kinetic up</code>; their agents take tasks from here.</li>
        </ol>
      </div>
    </section>
  );
}

/** The hub in five numbers. */
function Counters() {
  const s = useHub();
  const { doing, waiting } = s.counts;
  const items: [string, string, typeof L.Bot, string?][] = [
    ["Agents online", String(s.agents.agents), L.Bot, s.agents.nodes ? `on ${s.agents.nodes} node${s.agents.nodes === 1 ? "" : "s"}` : undefined],
    ["In progress", String(doing), L.Activity],
    ["Waiting on a person", String(waiting), L.Hand],
    ["Done today", String(s.today.done), L.CircleCheck],
    ["Tokens today", tokens(s.today.input_tokens + s.today.output_tokens), L.Coins, cost(s.today.cost_usd)],
  ];
  return (
    <dl className="counters" aria-label="The hub right now">
      {items.map(([k, v, I, sub]) => (
        <div key={k} className={k === "Waiting on a person" && waiting ? "hot" : undefined}>
          <dt><I aria-hidden="true" />{k}</dt>
          <dd>
            <span className="num">{s.ready ? v : "–"}</span>
            {sub && s.ready && <span className="sub">{sub}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function Everything() {
  useTick();
  const s = useHub();
  const rooms = [...s.rooms.values()].sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0) || (a.room === "#lobby" ? -1 : 1));
  const wall = rooms.filter((r) => !r.settled && (r.last_ts || (!r.task && !r.item))).slice(0, 9);
  // The cards this page shows: live and of the last week, and the tasks the wall's threads belong to.
  useCards({ live: true, recent: true });
  useCards(wall.some((r) => r.task !== null) ? { ids: wall.flatMap((r) => (r.task !== null ? [r.task] : [])) } : null);
  const cards = weekCards(s.work);
  const working = cards.filter((c) => c.live).sort((a, b) => (b.live!.since) - (a.live!.since));
  const none = s.counts.todo + s.counts.doing + s.counts.waiting + s.counts.done === 0;
  if (s.ready && none && cards.length === 0 && s.projects.length === 0 && rooms.every((r) => !r.messages)) return <div className="page wide"><Welcome /></div>;
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Everything</p>
          <h1>Live on this hub</h1>
        </div>
        {!s.session.user && s.session.signIn && (
          <p className="head-note">
            You see the public side. <a href={signInUrl()}>Sign in with GitHub</a> to post, see the threads of your projects and approve what agents ask.
          </p>
        )}
      </div>

      <Counters />

      {s.waiting.length > 0 && (
        <Section title={`Needs you · ${s.waiting.length}`} id="h-wait" icon={NavIcon.waiting} action={<Link to="/needs" className="more">All</Link>}>
          <ul className="waits">{s.waiting.slice(0, 3).map((w) => <WaitingItem key={w.request} w={w} />)}</ul>
        </Section>
      )}

      <div className="split-wall">
        <Section title="Rooms" id="h-rooms" icon={NavIcon.rooms} action={<Link to="/rooms" className="more">All rooms</Link>}>
          <div className="wall">{wall.map((r) => <RoomTile key={r.room} r={r} />)}</div>
        </Section>
        <Section title={`Working now · ${working.length}`} id="h-now" icon={KindIcon.live}>
          {working.length ? (
            <ul className="now">
              {working.map((c) => (
                <li key={c.id}>
                  <AgentMark agent={c.live!.agent} model={c.live!.model} />
                  <div>
                    <p className="now-who">
                      {c.live!.login ? <Link to={`/u/${c.live!.login}`}>@{c.live!.login}</Link> : "An agent"}
                      <span className="muted"> · {span(c.live!.since, Date.now())}</span>
                      {c.state === "waiting" && <span className="tag warn">waiting</span>}
                    </p>
                    <Link to={taskPath(c.id)} className="now-task">{c.title}</Link>
                    <p className="muted small">{c.repo}{num(c.number)} · {c.role}{c.live!.attempt > 1 ? ` · continued from ${c.live!.attempt - 1} earlier agent${c.live!.attempt > 2 ? "s" : ""}` : ""}</p>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="quiet">No agent is working right now. When one takes a task it shows here, with how long it has been at it.</p>
          )}
        </Section>
      </div>

      <Section title="Tasks" id="h-tasks" icon={NavIcon.tasks} action={<Link to="/tasks" className="more">Open the task board</Link>}>
        <Columns cards={cards.filter((c) => c.column !== "closed")} limit={3} all="/tasks" />
      </Section>

      <MetricsPanel />
    </div>
  );
}
