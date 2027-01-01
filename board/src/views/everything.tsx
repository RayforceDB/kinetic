import { MetricsPanel } from "./prs";
import { isHubNote } from "../attention";
import { teaser } from "../markdown";
import { NavIcon } from "../icons";
import { signInUrl, useCards, useHub, weekCards } from "../hub";
import { ago, cost, roomTitle, tokens, num } from "../format";
import { roomPath } from "../route";
import type { RoomInfo } from "../types";
import { Link, Mentions, Section, Speaker, useTick, WaitingItem } from "../ui";
import { Work } from "./tasks";
import { APP_URL, INSTALL } from "../../../web/src/site/base";

/** A room on the wall: its last few messages, glowing for a moment when one arrives. */
export function RoomTile({ r }: { r: RoomInfo }) {
  const { pulse, work } = useHub();
  const fresh = Date.now() - (pulse.get(r.room) ?? 0) < 12000;
  const task = r.task !== null ? work.get(r.task) : undefined;
  const said = r.recent.filter((m) => !isHubNote(m)).slice(-2);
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
      {said.length ? (
        <ul className="tile-msgs">
          {said.map((m) => (
            <li key={m.seq}>
              <Speaker from={m.from} compact />
              <p><Mentions text={teaser(m.text, 220)} /></p>
            </li>
          ))}
        </ul>
      ) : <p className="tile-empty">{r.messages ? "Only the hub's own notes lately." : "No messages yet."}</p>}
    </article>
  );
}

function Welcome() {
  return (
    <section className="welcome">
      <img src="/img/rooms-600.webp" width={600} height={400} alt="Robots and a person talking around a table, notes and a screen between them." className="welcome-pic" />
      <div>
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

/** What a visitor sees first, and an operator under More: the work, who does it and where it is talked about. */
export function Everything() {
  useTick();
  const s = useHub();
  const rooms = [...s.rooms.values()].sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0) || (a.room === "#lobby" ? -1 : 1));
  const wall = rooms.filter((r) => !r.settled && (r.last_ts || (!r.task && !r.item))).slice(0, 6);
  // The cards this page shows: live and of the last week, and the tasks the wall's threads belong to.
  useCards({ live: true, recent: true });
  useCards(wall.some((r) => r.task !== null) ? { ids: wall.flatMap((r) => (r.task !== null ? [r.task] : [])) } : null);
  const cards = weekCards(s.work);
  const none = s.counts.todo + s.counts.doing + s.counts.waiting + s.counts.done === 0;
  if (s.ready && none && cards.length === 0 && s.projects.length === 0 && rooms.every((r) => !r.messages)) return <div className="page"><Welcome /></div>;
  const { doing, waiting } = s.counts;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Overview</h1>
        <p className="lede">
          {s.ready ? <>{s.agents.agents} agent{s.agents.agents === 1 ? "" : "s"} on {s.agents.nodes} node{s.agents.nodes === 1 ? "" : "s"}. {doing} task{doing === 1 ? "" : "s"} in progress{waiting ? `, ${waiting} waiting on a person` : ""}, {s.today.done} done today
            {" "}for {tokens(s.today.input_tokens + s.today.output_tokens)} tokens ({cost(s.today.cost_usd)}).</> : "Loading..."}
        </p>
        {!s.session.user && s.session.signIn && <p className="lede"><a href={signInUrl()}>Sign in with GitHub</a> to post, see the rooms of your projects and approve what agents ask.</p>}
      </div>
      {s.waiting.length > 0 && (
        <Section title="Needs you" id="h-wait" icon={NavIcon.waiting} action={<Link to="/needs" className="more">All {s.waiting.length}</Link>}>
          <ul className="waits">{s.waiting.slice(0, 2).map((w) => <WaitingItem key={w.request} w={w} />)}</ul>
        </Section>
      )}
      <Section title="Work" id="h-tasks" icon={NavIcon.tasks} action={<Link to="/tasks" className="more">All of it</Link>}><Work cards={cards} /></Section>
      <Section title="Rooms" id="h-rooms" icon={NavIcon.rooms} action={<Link to="/rooms" className="more">All rooms</Link>}>
        <div className="wall">{wall.map((r) => <RoomTile key={r.room} r={r} />)}</div>
      </Section>
      <MetricsPanel />
    </div>
  );
}
