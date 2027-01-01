import * as L from "lucide-react";
import { plainText, Ago, Link, Section, Speaker, WaitingItem } from "../ui";
import { leadRoomFor } from "../attention";
import { CONTROL_ROOM, roomTitle } from "../format";
import { useCards, useHub } from "../hub";
import { NavIcon } from "../icons";
import { groupNodes, nodesLine } from "../node-groups";
import { Everything } from "./everything";
import { type NodeCard, NodeLines } from "./nodes";
import { useHubQuery } from "../query";
import { AgentsAndWork } from "./projects";
import { isHubNote, LeadHead } from "./rooms";

// The page a signed-in person opens the board on: the lead, what waits on them, and the nodes; for an operator, while
// agents are free, also what stands still and why. Nothing else.

const cut = (text: string, n: number) => { const t = plainText(text); return t.length > n ? `${t.slice(0, n).trimEnd()}…` : t; };

/** The lead: whether it listens, and the last words of one's conversation with it (an operator's: the control room). */
function TheLead({ login }: { login: string }) {
  const s = useHub();
  const name = leadRoomFor(s.viewer.operator, login), room = s.rooms.get(name);
  const said = (room?.recent ?? []).filter((m) => !isHubNote(m)).slice(-2);
  const unread = room?.unread ?? 0;
  return (
    <Section title={name === CONTROL_ROOM ? roomTitle(name) : "The lead"} id="o-lead" icon={NavIcon.lead} action={unread > 0 ? <span className="unread-n">{unread > 98 ? "99+" : unread} new</span> : undefined}>
      <LeadHead short />
      {said.length > 0 && (
        <Link to="/lead" className="said" label="Open the conversation with the lead">
          {said.map((m) => (
            <span key={m.seq} className="said-one">
              <span className="said-who">{m.from.kind === "person" && m.from.login?.toLowerCase() === login.toLowerCase() ? "You" : <Speaker from={m.from} compact plain />} <span className="muted small"><Ago ts={m.ts} /></span></span>
              <span className="said-text">{cut(m.text, 320)}</span>
            </span>
          ))}
        </Link>
      )}
      <Link to="/lead" className="btn primary home-write"><L.MessageSquare aria-hidden="true" /> {said.length ? "Open the conversation" : "Write to the lead"}</Link>
    </Section>
  );
}

function Waits() {
  const { waiting } = useHub();
  // The tasks the entries speak of: their titles.
  const ids = [...new Set(waiting.flatMap((w) => (w.task !== null ? [w.task] : [])))];
  useCards(ids.length ? { ids } : null);
  const order = { approval: 0, question: 1, mention: 2 };
  const list = [...waiting].sort((a, b) => order[a.kind] - order[b.kind] || b.ts - a.ts);
  return (
    <Section title={list.length ? `Needs you · ${list.length}` : "Needs you"} id="o-needs" icon={NavIcon.waiting} action={list.length > 5 ? <Link to="/needs" className="more">All</Link> : undefined}>
      {list.length ? <ul className="waits">{list.slice(0, 5).map((w) => <WaitingItem key={w.request} w={w} />)}</ul> : <p className="quiet">Nothing waits on you.</p>}
    </Section>
  );
}

function TheNodes() {
  const { data, error } = useHubQuery<{ nodes: NodeCard[]; operator: boolean }>("nodes.list");
  const g = groupNodes(data?.nodes ?? [], Date.now()), off = g.offline.length + g.earlier.length;
  return (
    <Section title="Nodes" id="o-nodes" icon={NavIcon.nodes} action={<Link to="/nodes" className="more">All</Link>}>
      {error ? <p className="error">{error}</p> : !data ? <p className="quiet" aria-busy="true">Loading the nodes...</p>
        : !data.nodes.length ? <p className="quiet">{data.operator ? "No node has connected yet." : "You have no node on this hub."}</p> : (
          <>
            <p className="nodes-sum">{nodesLine(g.online)}{off ? <span className="muted"> · {off} offline</span> : null}</p>
            <NodeLines list={g.online} />
          </>
        )}
    </Section>
  );
}

export function Home() {
  const s = useHub();
  if (!s.ready) return <div className="page"><p className="quiet" aria-busy="true">{s.error ? `Could not load the board: ${s.error}` : "Loading the board..."}</p></div>;
  // Signed out there is no conversation and nothing waits: the public board.
  if (!s.session.user || s.viewer.kind !== "person" || !s.viewer.login) return <Everything />;
  return (
    <div className="page wide home">
      <h1 className="sr-only">Home</h1>
      <TheLead login={s.viewer.login} />
      <Waits />
      <TheNodes />
      <AgentsAndWork home />
    </div>
  );
}
