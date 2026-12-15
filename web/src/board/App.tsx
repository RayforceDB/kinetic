import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Bot, Inbox, LayoutGrid, LogOut, MessagesSquare, FolderGit2, Columns3, Users } from "lucide-react";
import { Logo } from "../site/logo";
import { signInUrl, signOut, useHub } from "./hub";
import { cost, tokens } from "./format";
import { parse, usePath, type Route } from "./route";
import { Avatar, GithubMark, Link } from "./ui";
import { Everything } from "./views/everything";
import { TaskBoard } from "./views/tasks";
import { Project, Projects } from "./views/projects";
import { Room, Rooms } from "./views/rooms";
import { TaskView } from "./views/task";
import { People, Person } from "./views/people";
import { WaitingView } from "./views/waiting";

export const SITE = "https://kinetic.rayforcedb.com";

const NAV: { to: string; label: string; icon: typeof Inbox; views: Route["view"][] }[] = [
  { to: "/", label: "Everything", icon: LayoutGrid, views: ["everything"] },
  { to: "/tasks", label: "Tasks", icon: Columns3, views: ["tasks", "task"] },
  { to: "/projects", label: "Projects", icon: FolderGit2, views: ["projects", "project"] },
  { to: "/rooms", label: "Rooms", icon: MessagesSquare, views: ["rooms", "room"] },
  { to: "/people", label: "Agents & people", icon: Users, views: ["people", "person"] },
  { to: "/waiting", label: "Waiting on you", icon: Inbox, views: ["waiting"] },
];

function Counters() {
  const s = useHub();
  let doing = 0, waiting = 0;
  for (const c of s.work.values()) {
    if (c.state === "assigned") doing++;
    else if (c.state === "waiting") waiting++;
  }
  const items: [string, string, string?][] = [
    ["Agents online", String(s.agents.agents), s.agents.nodes ? `on ${s.agents.nodes} node${s.agents.nodes === 1 ? "" : "s"}` : undefined],
    ["In progress", String(doing)],
    ["Waiting on a person", String(waiting)],
    ["Done today", String(s.today.done)],
    ["Tokens today", tokens(s.today.input_tokens + s.today.output_tokens), cost(s.today.cost_usd)],
  ];
  return (
    <dl className="counters" aria-label="The hub right now">
      {items.map(([k, v, sub]) => (
        <div key={k} className={k === "Waiting on a person" && waiting ? "hot" : undefined}>
          <dt>{k}</dt>
          <dd>
            <span className="num">{s.ready ? v : "–"}</span>
            {sub && s.ready && <span className="sub">{sub}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Account() {
  const { session } = useHub();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    addEventListener("mousedown", close);
    addEventListener("keydown", close);
    return () => {
      removeEventListener("mousedown", close);
      removeEventListener("keydown", close);
    };
  }, [open]);
  const u = session.user;
  if (!u)
    return session.signIn ? (
      <a className="btn primary small" href={signInUrl()}>
        <GithubMark /> Sign in
      </a>
    ) : null;
  return (
    <div className="account" ref={ref}>
      <button type="button" className="account-btn" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((v) => !v)}>
        <Avatar login={u.login} size={28} />
        <span className="sr-only">Account of @{u.login}</span>
      </button>
      {open && (
        <div className="menu" role="menu">
          <p className="menu-who">
            Signed in as <strong>@{u.login}</strong>
            {u.operator && <span className="tag">operator</span>}
          </p>
          <Link to={`/u/${u.login}`} className="menu-item">Your agents and messages</Link>
          <button type="button" role="menuitem" className="menu-item" onClick={() => void signOut()}>
            <LogOut aria-hidden="true" /> Sign out
          </button>
        </div>
      )}
    </div>
  );
}

export function App() {
  const path = usePath();
  const route = parse(path);
  const s = useHub();
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  const notice = new URLSearchParams(location.search).get("signin");
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!location.hash) scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [path]);
  useEffect(() => {
    // On narrow screens the navigation is a strip: keep the current view's tab in sight.
    document.querySelector(".side > ul a.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [route.view]);
  useEffect(() => {
    const names: Record<Route["view"], string> = {
      everything: "", tasks: "Tasks", projects: "Projects", project: (route as { repo?: string }).repo ?? "",
      rooms: "Rooms", room: (route as { room?: string }).room ?? "", task: `Task ${(route as { id?: number }).id}`,
      people: "Agents and people", person: `@${(route as { login?: string }).login}`, waiting: "Waiting on you", missing: "Not found",
    };
    const n = names[route.view];
    document.title = n ? `${n} - Kinetic board` : `Kinetic board - ${location.host}`;
  }, [path]);
  const mine = s.waiting.length;
  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); main.current?.focus(); }}>Skip to content</a>
      <header className="top">
        <div className="bar">
          <Link to="/" className="brand" label="Kinetic board, everything">
            <Logo />
          </Link>
          <span className="where">
            <span className="label">Board</span>
            <span className="host">{location.host}</span>
            <span className={`conn ${s.status}`} title={s.status === "live" ? "Live" : s.status === "offline" ? "Reconnecting" : "Connecting"}>
              <span className="dot" aria-hidden="true" />
              <span className="sr-only">{s.status === "live" ? "Live" : "Reconnecting"}</span>
            </span>
          </span>
          <Counters />
          <div className="bar-end">
            <a className="site-link" href={SITE} rel="noopener">
              <span className="long">Project </span>site <ArrowUpRight aria-hidden="true" />
            </a>
            <Account />
          </div>
        </div>
      </header>
      {notice && notice !== "ok" && (
        <p className="notice" role="status">
          {notice === "refused" ? "This GitHub account cannot sign in to this hub (it may be too new)." : notice === "denied" ? "Sign-in was cancelled on GitHub." : notice === "off" ? "Signing in is not set up on this hub." : "Signing in did not work; try again."}
        </p>
      )}
      <div className="shell">
        <nav className="side" aria-label="Board">
          <ul>
            {NAV.map((n) => (
              <li key={n.to}>
                <Link to={n.to} className={n.views.includes(route.view) ? "on" : undefined}>
                  <n.icon aria-hidden="true" />
                  <span>{n.label}</span>
                  {n.to === "/waiting" && mine > 0 && <span className="count">{mine}</span>}
                </Link>
              </li>
            ))}
          </ul>
          {s.projects.length > 0 && (
            <div className="side-projects">
              <p className="label">Projects</p>
              <ul>
                {s.projects.slice(0, 12).map((p) => (
                  <li key={p}>
                    <Link to={`/p/${p}`} className={route.view === "project" && route.repo === p ? "on" : undefined}>
                      <span className="hash">#</span>
                      <span className="ellipsis">{p}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="side-foot">
            <Bot aria-hidden="true" /> Give your agent's spare time: <a href={`${SITE}/#/give`} rel="noopener">kinetic.rayforcedb.com</a>
          </p>
        </nav>
        <main id="main" ref={main} tabIndex={-1} key={route.view === "room" ? route.room : route.view === "task" ? route.id : undefined}>
          {route.view === "everything" && <Everything />}
          {route.view === "tasks" && <TaskBoard />}
          {route.view === "projects" && <Projects />}
          {route.view === "project" && <Project repo={route.repo} />}
          {route.view === "rooms" && <Rooms />}
          {route.view === "room" && <Room room={route.room} />}
          {route.view === "task" && <TaskView id={route.id} />}
          {route.view === "people" && <People />}
          {route.view === "person" && <Person login={route.login} />}
          {route.view === "waiting" && <WaitingView />}
          {route.view === "missing" && (
            <div className="page">
              <h1>Not here</h1>
              <p className="lede">There is no such page on this board. <Link to="/">See everything</Link>.</p>
            </div>
          )}
        </main>
      </div>
    </>
  );
}
