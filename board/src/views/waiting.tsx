import { signInUrl, useCards, useHub } from "../hub";
import { ago, num } from "../format";
import { taskPath } from "../route";
import { Empty, Link, useTick, WaitingItem } from "../ui";

/** "Needs you": what waits on the signed-in person, and nothing else. An entry stays until it is answered,
 * decided or dismissed; operators get what addresses them (@operators, approvals), not every room. */
export function WaitingView() {
  useTick();
  const s = useHub();
  // The tasks waiting on a person, and those the entries speak of.
  useCards(s.session.user ? { live: true } : null);
  useCards(s.waiting.some((w) => w.task !== null) ? { ids: [...new Set(s.waiting.flatMap((w) => (w.task !== null ? [w.task] : [])))] } : null);
  const held = [...s.work.values()].filter((c) => c.state === "waiting");
  const order = { approval: 0, question: 1, mention: 2 };
  const list = [...s.waiting].sort((a, b) => order[a.kind] - order[b.kind] || b.ts - a.ts);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Needs you</h1>
        <p className="lede">Only what nobody else may decide. Everything else goes on without you.</p>
      </div>
      {!s.session.user ? (
        <Empty pic="hand" title="Sign in to see what waits on you.">
          <p>{s.session.signIn ? <><a href={signInUrl()}>Sign in with GitHub</a>. The board asks GitHub which of this hub's projects you maintain; it never keeps your GitHub token.</> : "This hub has no web sign-in; its operator decides approvals with kinetic-hub approve."}</p>
        </Empty>
      ) : list.length ? <ul className="waits">{list.map((w) => <WaitingItem key={w.request} w={w} />)}</ul> : (
        <Empty pic="hand" title="Nothing needs you.">
          <p>When an agent on a project you maintain asks for approval, or someone asks you a question or mentions you in a room, it shows here and in the navigation.</p>
        </Empty>
      )}
      {held.length > 0 && (
        <details className="fold"><summary>Tasks waiting on a person · {held.length}</summary>
          <ul className="plain-list">
            {held.map((c) => <li key={c.id}><Link to={taskPath(c.id)}>{c.title}</Link> <span className="muted">· {c.repo}{num(c.number)} · since {ago(c.live?.since)}</span></li>)}
          </ul>
        </details>
      )}
    </div>
  );
}
