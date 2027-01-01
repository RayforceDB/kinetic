import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, lazy, Suspense, type ComponentType } from "react";
import { ArrowUpRight, Bell, BellOff, LogOut } from "lucide-react";
import { disableNotify, enableNotify, setBaseTitle, useNotifyState } from "./notify";
import { newerBuild, reload, watchBuild } from "./fresh";
import { SideNav, Tabs } from "./nav";
import { restore, useNarrow } from "./scroll";
import { Logo } from "../../web/src/site/logo";
import { signInUrl, signOut, useHub } from "./hub";
import { cameBack, keepPlaces, parse, usePath, type Route } from "./route";
import { Avatar, GithubMark, Link } from "./ui";

// Each view is a file of its own, fetched when it is first opened.
const view = <M, K extends keyof M>(from: () => Promise<M>, name: K) => lazy(async () => ({ default: (await from())[name] as M[K] & ComponentType<any> }));
const Home = view(() => import("./views/home"), "Home");
const Nodes = view(() => import("./views/nodes"), "Nodes");
const NodeView = view(() => import("./views/nodes"), "NodeView");
const Everything = view(() => import("./views/everything"), "Everything");
const TaskBoard = view(() => import("./views/tasks"), "TaskBoard");
const Project = view(() => import("./views/projects"), "Project");
const Projects = view(() => import("./views/projects"), "Projects");
const LeadView = view(() => import("./views/rooms"), "LeadView");
const Room = view(() => import("./views/rooms"), "Room");
const Rooms = view(() => import("./views/rooms"), "Rooms");
const TaskView = view(() => import("./views/task"), "TaskView");
const People = view(() => import("./views/people"), "People");
const Person = view(() => import("./views/people"), "Person");
const WaitingView = view(() => import("./views/waiting"), "WaitingView");
const Roles = view(() => import("./views/roles"), "Roles");
const RoleView = view(() => import("./views/roles"), "RoleView");
const FindingsView = view(() => import("./views/learn"), "FindingsView");
const RecommendationsView = view(() => import("./views/learn"), "RecommendationsView");
const MemoryView = view(() => import("./views/memory"), "MemoryView");

export const SITE = "https://kinetic.rayforcedb.com";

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

/** Turns the system's notifications on or off for this browser (a click: browsers ask only then). */
function NotifyBell() {
  const { session } = useHub();
  const n = useNotifyState();
  const [hint, setHint] = useState(false);
  if (!session.user || n === "unsupported") return null;
  const title = n === "on" ? "Notifications are on: click to turn them off"
    : n === "blocked" ? "Notifications are blocked for this site in the browser: allow them in its site settings"
    : n === "install" ? "On iPhone and iPad, notifications come to the board added to the Home Screen: Share, Add to Home Screen, open it from there and turn them on"
    : "Get a notification when the lead answers you or something waits on you";
  if (n === "install")
    return (
      <span className="bell-wrap">
        <button type="button" className="bell-btn" title={title} aria-expanded={hint} onClick={() => setHint((v) => !v)}>
          <BellOff aria-hidden="true" />
          <span className="sr-only">Notifications</span>
        </button>
        {hint && <span className="bell-hint" role="note">{title}.</span>}
      </span>
    );
  return (
    <button type="button" className={`bell-btn${n === "on" ? " on" : ""}`} title={title} aria-pressed={n === "on"} disabled={n === "blocked"}
      onClick={() => (n === "on" ? disableNotify() : void enableNotify())}>
      {n === "on" ? <Bell aria-hidden="true" /> : <BellOff aria-hidden="true" />}
      <span className="sr-only">{title}</span>
    </button>
  );
}

/** A newer board is there and the page could not take it by itself yet (fresh.ts): something is typed here. */
function NewBoard() {
  const build = useSyncExternalStore(watchBuild, newerBuild);
  if (!build) return null;
  return (
    <p className="notice new-board" role="status">
      The board has a new version. It loads by itself when you are not in the middle of something. <button type="button" className="link-btn" onClick={reload}>Load it now</button>
    </p>
  );
}

export function App() {
  const path = usePath();
  const route = parse(path);
  const s = useHub();
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  const notice = new URLSearchParams(location.search).get("signin");
  const narrow = useNarrow(860);
  useEffect(keepPlaces, []);
  // Before the views' own effects: a room goes to its message after this, and a later jump to the top would undo it.
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    // Back to a page: where it was left (a room sees to its own place). A new one: from its top.
    const was = cameBack();
    if (was !== null && route.view !== "room" && route.view !== "lead") restore(was);
    else scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [path]);
  useEffect(() => {
    const names: Record<Route["view"], string> = {
      home: "", everything: "Everything", tasks: "Tasks", projects: "Projects", project: (route as { repo?: string }).repo ?? "",
      rooms: "Rooms", room: (route as { room?: string }).room ?? "", task: `Task ${(route as { id?: number }).id}`,
      people: "Agents and people", person: `@${(route as { login?: string }).login}`, waiting: "Needs you", lead: "The lead", missing: "Not found",
      roles: "Roles", role: `Role ${(route as { name?: string }).name}`, nodes: "Nodes", node: "Node", findings: "Findings", recommendations: "Recommendations", memory: "Lead's memory",
    };
    const n = names[route.view];
    setBaseTitle(n ? `${n} - Kinetic board` : `Kinetic board - ${location.host}`);
  }, [path]);
  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); main.current?.focus(); }}>Skip to content</a>
      <header className="top">
        <div className="bar">
          <Link to="/" className="brand" label="Kinetic board, home">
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
          <div className="bar-end">
            <a className="site-link" href={SITE} rel="noopener">
              <span className="long">Project </span>site <ArrowUpRight aria-hidden="true" />
            </a>
            <NotifyBell />
            <Account />
          </div>
        </div>
      </header>
      <NewBoard />
      {notice && notice !== "ok" && (
        <p className="notice" role="status">
          {notice === "refused" ? "This GitHub account cannot sign in to this hub (it may be too new)." : notice === "denied" ? "Sign-in was cancelled on GitHub." : notice === "off" ? "Signing in is not set up on this hub." : "Signing in did not work; try again."}
        </p>
      )}
      <div className="shell">
        {!narrow && <SideNav route={route} />}
        <main id="main" ref={main} tabIndex={-1} key={route.view === "room" ? route.room : route.view === "task" ? route.id : route.view === "role" ? route.name : route.view === "node" ? route.pin : undefined}>
          <Suspense fallback={<div className="page"><p className="quiet" aria-busy="true">Loading...</p></div>}>
            {route.view === "home" && <Home />}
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
            {route.view === "lead" && <LeadView />}
            {route.view === "roles" && <Roles />}
            {route.view === "role" && <RoleView name={route.name} project={route.project} />}
            {route.view === "findings" && <FindingsView />}
            {route.view === "recommendations" && <RecommendationsView />}
            {route.view === "memory" && <MemoryView />}
            {route.view === "nodes" && <Nodes />}
            {route.view === "node" && <NodeView pin={route.pin} />}
          </Suspense>
          {route.view === "missing" && (
            <div className="page">
              <h1>Not here</h1>
              <p className="lede">There is no such page on this board. <Link to="/">Go home</Link>.</p>
            </div>
          )}
        </main>
      </div>
      {narrow && <Tabs route={route} />}
    </>
  );
}
