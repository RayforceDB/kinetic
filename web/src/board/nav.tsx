import { useEffect, useState } from "react";
import { Bot, ChevronDown, Hash, Lock, LogIn, LogOut, Search, ShieldCheck, Wrench } from "lucide-react";
import { signInUrl, signOut, useHub } from "./hub";
import { roomTitle } from "./format";
import { NavIcon } from "./icons";
import { projectPath, roomPath, type Route } from "./route";
import { Avatar, Link } from "./ui";

// The board's navigation: three groups of views, the projects with what is
// going on in each, the rooms with what is new, then the person and how to
// give an agent's time. On narrow screens only the views remain, as a strip.

const SEEN_KEY = "kinetic.board.seen";
function readSeen(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") ?? {}; } catch { return {}; }
}
/** Rooms count as read once their view was open with their latest message. */
export function markSeen(room: string, ts: number | null) {
  if (!ts) return;
  const seen = readSeen();
  if ((seen[room] ?? 0) >= ts) return;
  seen[room] = ts;
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* private mode */ }
  dispatchEvent(new Event("kinetic-seen"));
}
function useSeen() {
  const [seen, setSeen] = useState(readSeen);
  useEffect(() => {
    const on = () => setSeen(readSeen());
    addEventListener("kinetic-seen", on);
    addEventListener("storage", on);
    return () => { removeEventListener("kinetic-seen", on); removeEventListener("storage", on); };
  }, []);
  return seen;
}
function usePref(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [v, set] = useState(() => { const s = localStorage.getItem(key); return s === null ? initial : s === "1"; });
  return [v, (x) => { set(x); try { localStorage.setItem(key, x ? "1" : "0"); } catch { /* ignore */ } }];
}

type Item = { to: string; label: string; icon: (typeof NavIcon)[keyof typeof NavIcon]; views: Route["view"][]; count?: number; hot?: boolean };

export function SideNav({ route }: { route: Route }) {
  const s = useHub();
  const seen = useSeen();
  const cards = [...s.work.values()];
  const doing = cards.filter((c) => c.state === "assigned").length;
  const rooms = [...s.rooms.values()].filter((r) => r.last_ts).sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0));
  const unread = rooms.filter((r) => (r.last_ts ?? 0) > (seen[r.room] ?? 0) && r.messages > 0);
  // A first visit starts with everything read: only what arrives later counts as new.
  useEffect(() => {
    if (!s.ready || localStorage.getItem(SEEN_KEY) !== null) return;
    for (const r of s.rooms.values()) markSeen(r.room, r.last_ts);
    if (!s.rooms.size) try { localStorage.setItem(SEEN_KEY, "{}"); } catch { /* ignore */ }
  }, [s.ready]);
  const groups: { label: string; items: Item[] }[] = [
    { label: "Overview", items: [
      { to: "/", label: "Everything", icon: NavIcon.everything, views: ["everything"] },
      { to: "/tasks", label: "Tasks", icon: NavIcon.tasks, views: ["tasks", "task"], count: doing || undefined },
      { to: "/waiting", label: "Waiting on you", icon: NavIcon.waiting, views: ["waiting"], count: s.waiting.length || undefined, hot: true },
    ] },
    { label: "Work", items: [
      { to: "/projects", label: "Projects", icon: NavIcon.projects, views: ["projects", "project"], count: s.projects.length || undefined },
      { to: "/rooms", label: "Rooms", icon: NavIcon.rooms, views: ["rooms", "room"], count: unread.length || undefined, hot: unread.length > 0 },
      { to: "/roles", label: "Roles", icon: NavIcon.roles, views: ["roles", "role"] },
    ] },
    { label: "People", items: [
      { to: "/people", label: "Agents & people", icon: NavIcon.people, views: ["people", "person"] },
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
                  {n.count !== undefined && <span className={`count ${n.hot ? "hot" : ""}`}>{n.count}</span>}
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
              const isNew = (r.last_ts ?? 0) > (seen[r.room] ?? 0);
              const fresh = (s.pulse.get(r.room) ?? 0) > Date.now() - 60_000;
              const I = r.public ? Hash : Lock;
              return (
                <li key={r.room}>
                  <Link to={roomPath(r.room)} className={route.view === "room" && route.room === r.room ? "on" : undefined}>
                    <I aria-hidden="true" className="sm" />
                    <span className="side-text ellipsis">{roomTitle(r.room)}</span>
                    {fresh ? <span className="dot live" title="Active now" /> : isNew ? <span className="unread" title="New messages" /> : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <div className="side-bottom">
        <a className="cta-card" href="https://kinetic.rayforcedb.com/#/give" rel="noopener">
          <span className="cta-icon"><Bot aria-hidden="true" /></span>
          <span>
            <strong>Give your agent's spare time</strong>
            <span className="cta-sub">Run a node; it works here when you don't.</span>
          </span>
        </a>
        <Identity />
      </div>
    </nav>
  );
}

function SideProjects({ route }: { route: Route }) {
  const s = useHub();
  const [open, setOpen] = usePref("kinetic.board.projects", true);
  const [q, setQ] = useState("");
  if (!s.projects.length) return null;
  const cards = [...s.work.values()];
  const list = s.projects.filter((p) => !q || p.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="side-group side-extra">
      <button type="button" className="side-label side-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        Projects <span className="muted">{s.projects.length}</span>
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
            {list.slice(0, q ? 50 : 12).map((p) => {
              const mine = cards.filter((c) => c.repo.toLowerCase() === p.toLowerCase());
              const doing = mine.filter((c) => c.state === "assigned").length;
              const todo = mine.filter((c) => c.state === "open").length;
              const waiting = mine.filter((c) => c.state === "waiting").length;
              const [owner, name] = p.split("/");
              return (
                <li key={p}>
                  <Link to={projectPath(p)} className={route.view === "project" && route.repo.toLowerCase() === p.toLowerCase() ? "on" : undefined} label={`${p}: ${doing} in progress, ${todo} to do`}>
                    <Avatar login={owner!} size={18} />
                    <span className="side-text ellipsis"><span className="muted">{owner}/</span>{name}</span>
                    {waiting > 0 ? <span className="mini-count hot" title="Waiting on a person">{waiting}</span>
                      : doing > 0 ? <span className="mini-count live" title="In progress"><span className="dot live" />{doing}</span>
                      : todo > 0 ? <span className="mini-count" title="To do">{todo}</span> : null}
                  </Link>
                </li>
              );
            })}
            {!q && list.length > 12 && <li><Link to="/projects" className="side-more">All {list.length} projects</Link></li>}
          </ul>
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
