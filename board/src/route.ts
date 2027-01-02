import { root } from "./scroller";
import { useEffect, useState } from "react";

// The board's views live at real paths on the hub (the hub serves index.html for each).
export type Route =
  | { view: "home" }
  | { view: "everything" }
  | { view: "tasks" }
  | { view: "projects" }
  | { view: "project"; repo: string }
  | { view: "rooms" }
  | { view: "room"; room: string }
  | { view: "task"; id: number }
  | { view: "people" }
  | { view: "person"; login: string }
  | { view: "waiting" }
  | { view: "lead" }
  | { view: "roles" }
  | { view: "role"; name: string; project?: string }
  | { view: "nodes" }
  | { view: "node"; pin: string }
  | { view: "findings" }
  | { view: "recommendations" }
  | { view: "memory" }
  | { view: "goals"; repo?: string }
  | { view: "missing" };

export function parse(path: string): Route {
  const p = path.replace(/\/+$/, "") || "/";
  if (p === "/") return { view: "home" };
  // "Needs you" lives at /needs; /waiting is its older name.
  if (p === "/needs") return { view: "waiting" };
  if (p === "/lead") return { view: "lead" };
  if (p === "/goals") return { view: "goals" };
  if (p === "/everything" || p === "/tasks" || p === "/projects" || p === "/rooms" || p === "/people" || p === "/waiting" || p === "/roles" || p === "/nodes" || p === "/findings" || p === "/recommendations" || p === "/memory") return { view: p.slice(1) } as Route;
  let m = /^\/p\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})$/.exec(p);
  if (m) return { view: "project", repo: m[1]! };
  m = /^\/goals\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})$/.exec(p);
  if (m) return { view: "goals", repo: m[1]! };
  m = /^\/r\/([A-Za-z0-9._/-]{1,140})$/.exec(p);
  if (m) return { view: "room", room: "#" + m[1] };
  m = /^\/t\/(\d{1,15})$/.exec(p);
  if (m) return { view: "task", id: Number(m[1]) };
  m = /^\/u\/([A-Za-z0-9-]{1,39})$/.exec(p);
  if (m) return { view: "person", login: m[1]! };
  m = /^\/nodes\/([0-9a-f]{64})$/.exec(p);
  if (m) return { view: "node", pin: m[1]! };
  m = /^\/roles\/([a-z][a-z0-9-]{0,31})(?:\/in\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}))?$/.exec(p);
  if (m) return m[2] ? { view: "role", name: m[1]!, project: m[2] } : { view: "role", name: m[1]! };
  return { view: "missing" };
}

export const roomPath = (room: string) => `/r/${room.replace(/^#/, "")}`;
export const taskPath = (id: number) => `/t/${id}`;
export const projectPath = (repo: string) => `/p/${repo}`;
export const personPath = (login: string) => `/u/${login}`;
export const nodePath = (pin: string) => `/nodes/${pin}`;
/** A project's goals, or all the viewer may see. */
export const goalsPath = (repo?: string | null) => (repo ? `/goals/${repo}` : "/goals");
/** A role's page; a project's own role is under /in/OWNER/REPO. */
export const rolePath = (name: string, project?: string | null) => (project ? `/roles/${name}/in/${project}` : `/roles/${name}`);

// Where each page of this tab's history stood when it was left, by its entry; and the place the way back leads to.
const places = new Map<string, number>();
let entry = "0", entries = 0, back: number | null = null;
const leave = () => places.set(entry, root().scrollTop);

export function go(to: string) {
  // The same place again (a link to a message already named): nothing new in the history, but the page goes there.
  if (to !== location.pathname + location.hash) {
    leave();
    entry = `${Date.now()}-${++entries}`;
    history.pushState({ entry }, "", to);
  }
  dispatchEvent(new PopStateEvent("popstate"));
}

/** The board puts the page where it was on the way back, once it is drawn (the browser would before). */
export function keepPlaces() {
  history.scrollRestoration = "manual";
  entry = history.state?.entry ?? "0";
}
// A move in the history, noted once however many listen, and before any of them draws: a listener's page is drawn as soon as it returns.
let noted: Event | null = null;
function arrive(e: Event) {
  if (e === noted || e.type !== "popstate") return;
  noted = e;
  back = null;
  if (!e.isTrusted) return;
  leave();
  entry = history.state?.entry ?? "0";
  back = places.get(entry) ?? null;
}
/** Where the page now shown was when it was left, if the reader came back to it. */
export const cameBack = () => back;

/** The message the address names (#m12), and a number that moves with each click on such a link. */
export function useNamed(): { seq: number | null; nth: number } {
  const read = () => Number(/^#m(\d{1,15})$/.exec(location.hash)?.[1] ?? 0) || null;
  const [named, set] = useState(() => ({ seq: read(), nth: 0 }));
  useEffect(() => {
    const on = (e: Event) => { arrive(e); set((n) => ({ seq: read(), nth: n.nth + 1 })); };
    addEventListener("popstate", on);
    addEventListener("hashchange", on);
    return () => { removeEventListener("popstate", on); removeEventListener("hashchange", on); };
  }, []);
  return named;
}

/** The current path; follows links and the back button. */
export function usePath(): string {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = (e: Event) => { arrive(e); setPath(location.pathname); };
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  return path;
}
