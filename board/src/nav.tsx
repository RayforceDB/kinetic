import { useEffect, useState, useSyncExternalStore } from "react";
import { ChevronDown, Hash, Lock, LogIn, LogOut, Menu, Moon, Search, ShieldCheck, Sun, Wrench } from "./icon-set";
import { countUnit, navCounts } from "./attention";
import { signInUrl, signOut, useHub, usePick } from "./hub";
import { CONTROL_ROOM, roomFull, roomTitle } from "./format";
import { NavIcon } from "./icons";
import { NotifyBell } from "./bell";
import { Logo } from "../../web/src/site/logo";
import { projectPath, roomPath, usePath, type Route } from "./route";
import { setTheme, theme, watchTheme } from "./theme";
import { Avatar, Link } from "./ui";

// The board's navigation. In front stand what a person comes for: the room where they talk with the lead, what waits on
// them, the work, and the nodes that do it. Then the rooms with something in them. All else is folded under More.
// Signed out there is no lead to talk to and nothing waits: the public views stand in front. On a phone the same is a
// bar at the bottom of the screen, and More opens a sheet.

function usePref(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [v, set] = useState(() => { const s = localStorage.getItem(key); return s === null ? initial : s === "1"; });
  return [v, (x) => { set(x); try { localStorage.setItem(key, x ? "1" : "0"); } catch { /* ignore */ } }];
}

type Item = { to: string; label: string; icon: (typeof NavIcon)[keyof typeof NavIcon]; views: Route["view"][]; count?: number; hot?: boolean; room?: string; unit?: (n: number) => string };

/** The views in front, and those under More. */
function useViews(): { front: Item[]; more: Item[] } {
  const s = useHub();
  const c = navCounts(s, s.session.user?.login);
  const signedIn = !!s.session.user;
  const nodes: Item = { to: "/nodes", label: "Nodes", icon: NavIcon.nodes, views: ["nodes", "node"], count: s.agents.nodes || undefined };
  const everything: Item = { to: signedIn ? "/everything" : "/", label: "Overview", icon: NavIcon.everything, views: signedIn ? ["everything"] : ["everything", "home"] };
  // Projects and rooms: counts of their own, not in the amber of "Needs you" (only what waits on the person is hot).
  const tasks: Item = { to: "/tasks", label: "Work", icon: NavIcon.tasks, views: ["tasks", "task"], count: s.counts.doing || undefined };
  const rest: Item[] = [
    { to: "/projects", label: "Projects", icon: NavIcon.projects, views: ["projects", "project"], count: s.projects.length || undefined },
    { to: "/rooms", label: "All rooms", icon: NavIcon.rooms, views: ["rooms", "room"], count: c.rooms || undefined, unit: countUnit.rooms },
    { to: "/people", label: "Agents & people", icon: NavIcon.people, views: ["people", "person"] },
    { to: "/roles", label: "Roles", icon: NavIcon.roles, views: ["roles", "role"] },
    // Findings and goals for maintainers and operators; recommendations of retrospectives for operators.
    ...(signedIn && (s.viewer.operator || s.viewer.maintains.length) ? [{ to: "/findings", label: "Findings", icon: NavIcon.findings, views: ["findings"] as Route["view"][] },
      { to: "/goals", label: "Goals", icon: NavIcon.goals, views: ["goals"] as Route["view"][] }] : []),
    ...(s.viewer.operator ? [{ to: "/recommendations", label: "Recommendations", icon: NavIcon.recommendations, views: ["recommendations"] as Route["view"][] },
      { to: "/memory", label: "Lead's memory", icon: NavIcon.memory, views: ["memory"] as Route["view"][] }] : []),
  ];
  if (!signedIn) return { front: [everything, tasks, nodes], more: rest };
  return {
    front: [
      // An operator talks with the lead in the control room, with the advisor and the other operators.
      { to: "/", label: s.viewer.operator ? roomTitle(CONTROL_ROOM) : "The lead", icon: s.viewer.operator ? NavIcon.control : NavIcon.lead, views: ["home", "lead"], room: s.viewer.operator ? CONTROL_ROOM : undefined, count: c.lead || undefined, unit: countUnit.unread },
      { to: "/needs", label: "Needs you", icon: NavIcon.waiting, views: ["waiting"], count: c.needs || undefined, hot: true, unit: countUnit.needs },
      tasks,
      nodes,
    ],
    more: [everything, ...rest],
  };
}

function ItemLink({ n, route }: { n: Item; route: Route }) {
  const at = route.view === "room" ? route.room.toLowerCase() : null;
  // A room with a place of its own here is not also "Rooms".
  const on = (!!n.room && at === n.room) || (n.views.includes(route.view) && at !== CONTROL_ROOM);
  return (
    <Link to={n.to} className={on ? "on" : undefined}>
      <n.icon aria-hidden="true" />
      <span className="side-text">{n.label}</span>
      {n.count !== undefined && <span className={`count ${n.hot ? "hot" : ""}`} title={n.unit?.(n.count)}>
        {n.unit ? <><span aria-hidden="true">{n.count}</span><span className="sr-only">, {n.unit(n.count)}</span></> : n.count}
      </span>}
    </Link>
  );
}

/** The rooms with something lately: what is for one first. */
function RecentRooms({ route, limit = 7 }: { route: Route; limit?: number }) {
  const s = useHub();
  // Settled rooms (their work is over) stay out of the way, and so does the room that has a place of its own in front.
  const rooms = [...s.rooms.values()].filter((r) => r.last_ts && !r.settled && !r.room.startsWith("#lead/") && r.room !== CONTROL_ROOM)
    .sort((a, b) => Number((b.unread ?? 0) > 0) - Number((a.unread ?? 0) > 0) || (b.last_ts ?? 0) - (a.last_ts ?? 0));
  if (!rooms.length) return null;
  return (
    <div className="side-group">
      <p className="side-label">Rooms</p>
      <ul className="side-rooms">
        {rooms.slice(0, limit).map((r) => {
          const n = r.unread ?? 0, fresh = (s.pulse.get(r.room) ?? 0) > Date.now() - 60_000, I = r.public ? Hash : Lock;
          return (
            <li key={r.room}>
              <Link to={roomPath(r.room)} className={route.view === "room" && route.room === r.room ? "on" : undefined}>
                <I aria-hidden="true" />
                <span className="side-text ellipsis" title={roomFull(r.room, r.item)}>{r.item && r.task === null ? <><span className="muted">#{r.item.number}</span> {r.item.title || r.item.repo.split("/")[1]}</> : roomTitle(r.room)}</span>
                {n > 0 ? <span className="count" title={countUnit.unread(n)}><span aria-hidden="true">{n > 98 ? "99+" : n}</span><span className="sr-only">, {countUnit.unread(n)}</span></span>
                  : fresh ? <span className="dot live" title="Active now" /> : r.new ? <span className="dot new" title="New since you looked" /> : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What More holds: the other views, and the projects with what is going on in each. */
function More({ items, route }: { items: Item[]; route: Route }) {
  return (
    <>
      <ul>{items.map((n) => <li key={n.to}><ItemLink n={n} route={route} /></li>)}</ul>
      <SideProjects route={route} />
    </>
  );
}

/** The mark, and whether the board hears the hub. */
function Brand() {
  const status = usePick((s) => s.status), nodes = usePick((s) => s.agents.nodes);
  return (
    <div className="brand">
      <Link to="/" label="Kinetic board, home"><Logo /></Link>
      <span className={`conn ${status}`} title={location.host}>{status === "live" ? `${nodes} node${nodes === 1 ? "" : "s"}` : status === "offline" ? "reconnecting" : "connecting"}</span>
    </div>
  );
}

export function SideNav({ route }: { route: Route }) {
  const { front, more } = useViews();
  const signedIn = usePick((s) => !!s.session.user), ready = usePick((s) => s.ready);
  const [pref, setOpen] = usePref("kinetic.board.more", false);
  // A visitor sees the public board as it is; a person's own is short until they ask for more.
  const open = pref || (ready && !signedIn);
  // Folded, the view one is in still shows where one is.
  const here = open ? undefined : more.find((n) => n.views.includes(route.view));
  return (
    <nav className="side" aria-label="Board">
      <Brand />
      <ul>
        {front.map((n) => <li key={n.to}><ItemLink n={n} route={route} /></li>)}
        {here && <li><ItemLink n={here} route={route} /></li>}
      </ul>
      <RecentRooms route={route} />
      <div className="side-group">
        {signedIn && <button type="button" className="side-label side-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          More <ChevronDown aria-hidden="true" className={open ? "" : "shut"} />
        </button>}
        {open && <More items={more} route={route} />}
      </div>
      <div className="side-bottom">
        <Identity />
      </div>
    </nav>
  );
}

/** The navigation on a phone: a bar under the thumb, the rest in a sheet over the page. */
export function Tabs({ route }: { route: Route }) {
  const { front, more } = useViews();
  const [open, setOpen] = useState(false);
  const path = usePath();
  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    addEventListener("keydown", esc);
    return () => removeEventListener("keydown", esc);
  }, [open]);
  const inMore = more.some((n) => n.views.includes(route.view));
  return (
    <>
      {open && <div className="sheet side" role="dialog" aria-label="More">
        <Brand />
        <RecentRooms route={route} />
        <More items={more} route={route} />
        <div className="side-bottom"><Identity /></div>
      </div>}
      <nav className="tabs" aria-label="Board" onClick={(e) => { if ((e.target as Element).closest("a")) setOpen(false); }}>
        {front.map((n) => <ItemLink key={n.to} n={n} route={open ? { view: "missing" } : route} />)}
        <button type="button" className={open || inMore ? "on" : undefined} aria-expanded={open} onClick={() => setOpen(!open)}>
          <Menu aria-hidden="true" /><span className="side-text">More</span>
        </button>
      </nav>
    </>
  );
}

function SideProjects({ route }: { route: Route }) {
  const s = useHub();
  const [open, setOpen] = usePref("kinetic.board.projects", false);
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
    <div className="side-group">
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

/** Dark or light, as the person chose or the system has it. */
function ThemeButton() {
  const now = useSyncExternalStore(watchTheme, theme), other = now === "dark" ? "light" : "dark";
  return <button type="button" className="icon-btn" onClick={() => setTheme(other)} aria-label={`Switch to ${other}`} title={`Switch to ${other}`}>{now === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}</button>;
}

function Identity() {
  const s = useHub();
  const u = s.session.user, maintains = s.viewer.maintains.length;
  return (
    <div className="identity">
      {u ? <>
        <Avatar login={u.login} size={28} />
        <div className="identity-who">
          <Link to={`/u/${u.login}`}>@{u.login}</Link>
          {u.operator ? <span><ShieldCheck aria-hidden="true" /> operator</span> : maintains ? <span><Wrench aria-hidden="true" /> maintains {maintains}</span> : null}
        </div>
      </> : s.session.signIn ? <a className="btn" href={signInUrl()}><LogIn aria-hidden="true" /> Sign in with GitHub</a> : null}
      <span className="identity-tools">
        <ThemeButton />
        <NotifyBell />
        {u && <button type="button" className="icon-btn" onClick={() => void signOut()} aria-label="Sign out" title="Sign out"><LogOut aria-hidden="true" /></button>}
      </span>
    </div>
  );
}
