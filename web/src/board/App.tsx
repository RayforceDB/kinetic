import { useEffect, useRef, useState } from "react";
import { Activity, ArrowUpRight, Bell, BellOff, CircleCheck, Coins, Hand, LogOut, Bot } from "lucide-react";
import { disableNotify, enableNotify, setBaseTitle, useNotifyState } from "./notify";
import { SideNav } from "./nav";
import { Nodes, NodeView, UpdatesIndicator } from "./views/nodes";
import { Logo } from "../site/logo";
import { signInUrl, signOut, useHub } from "./hub";
import { cost, tokens } from "./format";
import { go, parse, usePath, type Route } from "./route";
import { Avatar, GithubMark, Link } from "./ui";
import { Everything } from "./views/everything";
import { TaskBoard } from "./views/tasks";
import { Project, Projects } from "./views/projects";
import { LeadView, Room, Rooms } from "./views/rooms";
import { TaskView } from "./views/task";
import { People, Person } from "./views/people";
import { WaitingView } from "./views/waiting";
import { Roles, RoleView } from "./views/roles";
import { FindingsView, RecommendationsView } from "./views/learn";

export const SITE = "https://kinetic.rayforcedb.com";


function Counters() {
  const s = useHub();
  const { doing, waiting } = s.counts;
  const items: [string, string, typeof Bot, string?][] = [
    ["Agents online", String(s.agents.agents), Bot, s.agents.nodes ? `on ${s.agents.nodes} node${s.agents.nodes === 1 ? "" : "s"}` : undefined],
    ["In progress", String(doing), Activity],
    ["Waiting on a person", String(waiting), Hand],
    ["Done today", String(s.today.done), CircleCheck],
    ["Tokens today", tokens(s.today.input_tokens + s.today.output_tokens), Coins, cost(s.today.cost_usd)],
  ];
  return (
    <dl className="counters" aria-label="The hub right now">
      {items.map(([k, v, I, sub]) => (
        <div key={k} className={k === "Waiting on a person" && waiting ? "hot" : undefined}>
          <dt><I aria-hidden="true" />{k}</dt>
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

export function App() {
  const path = usePath();
  const route = parse(path);
  const s = useHub();
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  const notice = new URLSearchParams(location.search).get("signin");
  // The board opens on "Needs you" when something waits on the person (once, on the first paint at /).
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !s.ready) return;
    opened.current = true;
    if (route.view === "everything" && location.pathname === "/" && s.session.user && s.waiting.length) go("/needs");
  }, [s.ready]);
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
    document.querySelector(".side .side-group:not(.side-extra) a.on")?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [route.view, s.ready, s.agents.nodes, s.rooms.size]);
  useEffect(() => {
    const names: Record<Route["view"], string> = {
      everything: "", tasks: "Tasks", projects: "Projects", project: (route as { repo?: string }).repo ?? "",
      rooms: "Rooms", room: (route as { room?: string }).room ?? "", task: `Task ${(route as { id?: number }).id}`,
      people: "Agents and people", person: `@${(route as { login?: string }).login}`, waiting: "Needs you", lead: "The lead", missing: "Not found",
      roles: "Roles", role: `Role ${(route as { name?: string }).name}`, nodes: "Nodes", node: "Node", findings: "Findings", recommendations: "Recommendations",
    };
    const n = names[route.view];
    setBaseTitle(n ? `${n} - Kinetic board` : `Kinetic board - ${location.host}`);
  }, [path]);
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
            <UpdatesIndicator />
            <a className="site-link" href={SITE} rel="noopener">
              <span className="long">Project </span>site <ArrowUpRight aria-hidden="true" />
            </a>
            <NotifyBell />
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
        <SideNav route={route} />
        <main id="main" ref={main} tabIndex={-1} key={route.view === "room" ? route.room : route.view === "task" ? route.id : route.view === "role" ? route.name : route.view === "node" ? route.pin : undefined}>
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
          {route.view === "nodes" && <Nodes />}
          {route.view === "node" && <NodeView pin={route.pin} />}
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
