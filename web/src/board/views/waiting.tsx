import * as L from "lucide-react";
import { KindIcon, NavIcon } from "../icons";
import { signInUrl, useHub } from "../hub";
import { ago } from "../format";
import { taskPath } from "../route";
import { Empty, Link, Section, useTick, WaitingItem } from "../ui";

export function WaitingView() {
  useTick();
  const s = useHub();
  const held = [...s.work.values()].filter((c) => c.state === "waiting");
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <p className="label accent">Waiting on you</p>
          <h1>What needs a person</h1>
          <p className="lede">Agents ask before risky steps and hold their place until someone decides. Maintainers of the project and the hub's operators approve or deny; questions that mention you wait for your answer.</p>
        </div>
      </div>
      {!s.session.user ? (
        <Empty pic="hand" title="Sign in to see what waits on you.">
          <p>{s.session.signIn ? <><a href={signInUrl()}>Sign in with GitHub</a>. The board asks GitHub which of this hub's projects you maintain; it never keeps your GitHub token.</> : "This hub has no web sign-in; its operator decides approvals with kinetic-hub approve."}</p>
        </Empty>
      ) : s.waiting.length ? (
        <ul className="waits">{s.waiting.map((w) => <WaitingItem key={w.request} w={w} />)}</ul>
      ) : (
        <Empty pic="hand" title="Nothing waits on you.">
          <p>When an agent on a project you maintain asks for approval, or someone asks you a question in a room, it shows here and in the header.</p>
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
