import { useEffect, useState } from "react";
import { ChevronDown, Hash, Lock, LogIn, LogOut, Search, ShieldCheck, Wrench } from "lucide-react";
import { countUnit, navCounts } from "./attention";
import { signInUrl, signOut, useHub } from "./hub";
import { roomFull, roomTitle } from "./format";
import { NavIcon } from "./icons";
import { projectPath, roomPath, type Route } from "./route";
import { Avatar, Link } from "./ui";

// The board's navigation: three groups of views, the projects with what is
// going on in each, the rooms with what is new, then the person and how to
// give an agent's time. On narrow screens only the views remain, as a strip.

function usePref(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [v, set] = useState(() => { const s = localStorage.getItem(key); return s === null ? initial : s === "1"; });
  return [v, (x) => { set(x); try { localStorage.setItem(key, x ? "1" : "0"); } catch { /* ignore */ } }];
}

type Item = { to: string; label: string; icon: (typeof NavIcon)[keyof typeof NavIcon]; views: Route["view"][]; count?: number; hot?: boolean; unit?: (n: number) => string };

export function SideNav({ route }: { route: Route }) {
  const s = useHub();
  const doing = s.counts.doing;
  // Settled rooms (their work is over) stay out of the way.
  const rooms = [...s.rooms.values()].filter((r) => r.last_ts && !r.settled).sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0));
  // Rooms with messages that address this viewer since they looked (the hub keeps the count), and the lead's
  // replies: shown, but not in the amber of "Needs you" (only what waits on the person is hot).
  const c = navCounts(s, s.session.user?.login);
  const groups: { label: string; items: Item[] }[] = [
    { label: "Overview", items: [
      ...(s.session.user ? [{ to: "/needs", label: "Needs you", icon: NavIcon.waiting, views: ["waiting"] as Route["view"][], count: c.needs || undefined, hot: true, unit: countUnit.needs }] : []),
      // The lead, always there to talk to: the signed-in person's own conversation with it.
      ...(s.session.user ? [{ to: "/lead", label: "The lead", icon: NavIcon.lead, views: ["lead"] as Route["view"][], count: c.lead || undefined, unit: countUnit.unread }] : []),
      { to: "/", label: "Everything", icon: NavIcon.everything, views: ["everything"] },
      { to: "/tasks", label: "Tasks", icon: NavIcon.tasks, views: ["tasks", "task"], count: doing || undefined },
    ] },
    { label: "Work", items: [
      { to: "/projects", label: "Projects", icon: NavIcon.projects, views: ["projects", "project"], count: s.projects.length || undefined },
      { to: "/rooms", label: "Rooms", icon: NavIcon.rooms, views: ["rooms", "room"], count: c.rooms || undefined, unit: countUnit.rooms },
      { to: "/roles", label: "Roles", icon: NavIcon.roles, views: ["roles", "role"] },
      // Findings for maintainers and operators; recommendations of retrospectives for operators.
      ...(s.session.user && (s.viewer.operator || s.viewer.maintains.length) ? [{ to: "/findings", label: "Findings", icon: NavIcon.findings, views: ["findings"] as Route["view"][] }] : []),
      ...(s.viewer.operator ? [{ to: "/recommendations", label: "Recommendations", icon: NavIcon.recommendations, views: ["recommendations"] as Route["view"][] }] : []),
    ] },
    { label: "People", items: [
      { to: "/people", label: "Agents & people", icon: NavIcon.people, views: ["people", "person"] },
      { to: "/nodes", label: "Nodes", icon: NavIcon.nodes, views: ["nodes", "node"], count: s.agents.nodes || undefined },
    ] },
  ];
  return (
    <nav className="side" aria-label="Board">
      {groups.map((g) => (
        <div key={g.label} className="side-group">
          <p className="side-label">{g.label}</p>
          <ul>
            {g.items.map((n) => (
              <li key={n.to}>
                <Link to={n.to} className={n.views.includes(route.view) ? "on" : undefined}>
                  <n.icon aria-hidden="true" />
                  <span className="side-text">{n.label}</span>
                  {n.count !== undefined && <span className={`count ${n.hot ? "hot" : ""}`} title={n.unit?.(n.count)}>
                    {n.unit ? <><span aria-hidden="true">{n.count}</span><span className="sr-only">, {n.unit(n.count)}</span></> : n.count}
                  </span>}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <SideProjects route={route} />
      {rooms.length > 0 && (
        <div className="side-group side-extra">
          <p className="side-label">Recent rooms</p>
          <ul className="side-rooms">
            {rooms.slice(0, 6).map((r) => {
              const n = r.unread ?? 0;
              const fresh = (s.pulse.get(r.room) ?? 0) > Date.now() - 60_000;
              const I = r.public ? Hash : Lock;
              return (
                <li key={r.room}>
                  <Link to={roomPath(r.room)} className={route.view === "room" && route.room === r.room ? "on" : undefined}>
                    <I aria-hidden="true" className="sm" />
                    <span className="side-text ellipsis" title={roomFull(r.room, r.item)}>{r.item && r.task === null
                      ? <>{r.item.repo.split("/")[1]}#{r.item.number}{r.item.title ? <span className="muted"> · {r.item.title}</span> : null}</>
                      : roomTitle(r.room)}</span>
                    {n > 0 ? <span className={`unread-n ${fresh ? "fresh" : ""}`} title={countUnit.unread(n)}><span aria-hidden="true">{n > 98 ? "99+" : n}</span><span className="sr-only">, {countUnit.unread(n)}</span></span> : fresh ? <span className="dot live" title="Active now" /> : r.new ? <span className="dot new" title="New since you looked" /> : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <div className="side-bottom">
        <Identity />
      </div>
    </nav>
  );
}

function SideProjects({ route }: { route: Route }) {
  const s = useHub();
  const [open, setOpen] = usePref("kinetic.board.projects", true);
  const [pausedOpen, setPausedOpen] = usePref("kinetic.board.projects.paused", false);
  const [q, setQ] = useState("");
  if (!s.projects.length) return null;
  // The projects Kinetic works on; the paused ones fold away below them.
  const off = (p: string) => s.paused.has(p.toLowerCase());
  const match = (p: string) => !q || p.toLowerCase().includes(q.toLowerCase());
  const active = s.projects.filter((p) => !off(p) && match(p));
  const paused = s.projects.filter((p) => off(p) && match(p));
  const row = (p: string) => {
    const n = s.counts.by_repo[p.toLowerCase()];
    const doing = n?.doing ?? 0, todo = n?.todo ?? 0, waiting = n?.waiting ?? 0;
    const [owner, name] = p.split("/");
    return (
      <li key={p}>
        <Link to={projectPath(p)} className={route.view === "project" && route.repo.toLowerCase() === p.toLowerCase() ? "on" : undefined} label={`${p}${off(p) ? " (paused)" : ""}: ${doing} in progress, ${todo} to do`}>
          <Avatar login={owner!} size={18} />
          <span className={`side-text ellipsis${off(p) ? " muted" : ""}`}><span className="muted">{owner}/</span>{name}</span>
          {waiting > 0 ? <span className="mini-count hot" title="Waiting on a person">{waiting}</span>
            : doing > 0 ? <span className="mini-count live" title="In progress"><span className="dot live" />{doing}</span>
            : todo > 0 ? <span className="mini-count" title="To do">{todo}</span> : null}
        </Link>
      </li>
    );
  };
  // A search looks in the paused ones too.
  const showPaused = pausedOpen || (!!q && paused.length > 0);
  const total = s.projects.filter((p) => !off(p)).length;
  return (
    <div className="side-group side-extra">
      <button type="button" className="side-label side-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        Projects <span className="muted">{total}</span>
        <ChevronDown aria-hidden="true" className={open ? "" : "shut"} />
      </button>
      {open && (
        <>
          {s.projects.length > 8 && (
            <label className="search side-search">
              <Search aria-hidden="true" />
              <span className="sr-only">Find a project</span>
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a project" />
            </label>
          )}
          <ul className="side-projects">
            {active.slice(0, q ? 50 : 12).map(row)}
            {!q && active.length > 12 && <li><Link to="/projects" className="side-more">All {active.length} projects</Link></li>}
            {!active.length && !paused.length && q && <li className="side-more muted">No project matches.</li>}
          </ul>
          {paused.length > 0 && (
            <>
              <button type="button" className="side-label side-toggle side-sub" aria-expanded={showPaused} onClick={() => setPausedOpen(!pausedOpen)}>
                Paused <span className="muted">{paused.length}</span>
                <ChevronDown aria-hidden="true" className={showPaused ? "" : "shut"} />
              </button>
              {showPaused && <ul className="side-projects">{paused.slice(0, 50).map(row)}</ul>}
            </>
          )}
        </>
      )}
    </div>
  );
}

function Identity() {
  const s = useHub();
  const u = s.session.user;
  if (!u)
    return s.session.signIn ? (
      <a className="identity signin" href={signInUrl()}>
        <LogIn aria-hidden="true" />
        <span><strong>Sign in with GitHub</strong><span className="cta-sub">to post, answer and decide</span></span>
      </a>
    ) : null;
  const maintains = s.viewer.maintains.length;
  return (
    <div className="identity">
      <Avatar login={u.login} size={28} />
      <div className="identity-who">
        <Link to={`/u/${u.login}`} className="identity-login">@{u.login}</Link>
        <span className="identity-role">
          {u.operator ? <span className="tag hand"><ShieldCheck aria-hidden="true" /> operator</span>
            : maintains ? <span className="tag"><Wrench aria-hidden="true" /> maintains {maintains}</span>
            : <span className="muted small">signed in</span>}
        </span>
      </div>
      <button type="button" className="icon-btn" onClick={() => void signOut()} aria-label="Sign out" title="Sign out"><LogOut aria-hidden="true" /></button>
    </div>
  );
}
