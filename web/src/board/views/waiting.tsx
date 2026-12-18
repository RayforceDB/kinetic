import * as L from "lucide-react";
import { signInUrl, useCards, useHub } from "../hub";
import { ago } from "../format";
import { taskPath } from "../route";
import { Empty, Link, Section, useTick, WaitingItem } from "../ui";

/** "Needs you": what waits on the signed-in person, and nothing else. An entry stays until it is answered,
 * decided or dismissed; operators get what addresses them (@operators, approvals), not every room. */
export function WaitingView() {
  useTick();
  const s = useHub();
  // The tasks waiting on a person, and those the entries speak of.
  useCards(s.session.user ? { live: true } : null);
  useCards(s.waiting.some((w) => w.task !== null) ? { ids: [...new Set(s.waiting.flatMap((w) => (w.task !== null ? [w.task] : [])))] } : null);
  const held = [...s.work.values()].filter((c) => c.state === "waiting");
  const groups: [string, typeof s.waiting][] = [
    ["Approvals to decide", s.waiting.filter((w) => w.kind === "approval")],
    ["Questions for you", s.waiting.filter((w) => w.kind === "question")],
    ["Mentions", s.waiting.filter((w) => w.kind === "mention")],
  ];
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <p className="label accent">Needs you</p>
          <h1>What waits on you</h1>
          <p className="lede">Only what is meant for you: approvals you decide, questions put to you, and messages that mention you (or <code>@operators</code>, <code>@maintainers</code> of your projects). Each stays here until it is answered, decided or dismissed. Everything else is in the rooms.</p>
        </div>
      </div>
      {!s.session.user ? (
        <Empty pic="hand" title="Sign in to see what waits on you.">
          <p>{s.session.signIn ? <><a href={signInUrl()}>Sign in with GitHub</a>. The board asks GitHub which of this hub's projects you maintain; it never keeps your GitHub token.</> : "This hub has no web sign-in; its operator decides approvals with kinetic-hub approve."}</p>
        </Empty>
      ) : s.waiting.length ? (
        groups.filter(([, list]) => list.length).map(([title, list]) => (
          <Section key={title} title={`${title} · ${list.length}`} id={`n-${title.length}`} icon={title.startsWith("Approvals") ? L.ShieldQuestion : title.startsWith("Questions") ? L.HelpCircle : L.AtSign}>
            <ul className="waits">{list.map((w) => <WaitingItem key={w.request} w={w} />)}</ul>
          </Section>
        ))
      ) : (
        <Empty pic="hand" title="Nothing needs you.">
          <p>When an agent on a project you maintain asks for approval, or someone asks you a question or mentions you in a room, it shows here and in the navigation.</p>
        </Empty>
      )}
      {held.length > 0 && (
        <Section title={`Tasks waiting on a person · ${held.length}`} id="w-held" icon={L.Hand}>
          <ul className="plain-list">
            {held.map((c) => <li key={c.id}><Link to={taskPath(c.id)}>{c.title}</Link> <span className="muted">· {c.repo}#{c.number} · since {ago(c.live?.since)}</span></li>)}
          </ul>
        </Section>
      )}
    </div>
  );
}
