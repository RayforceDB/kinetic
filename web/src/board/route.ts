import { useEffect, useState } from "react";

// The board's views live at real paths on the hub (the hub serves index.html for each).
export type Route =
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
  | { view: "missing" };

export function parse(path: string): Route {
  const p = path.replace(/\/+$/, "") || "/";
  if (p === "/") return { view: "everything" };
  // "Needs you" lives at /needs; /waiting is its older name.
  if (p === "/needs") return { view: "waiting" };
  if (p === "/lead") return { view: "lead" };
  if (p === "/tasks" || p === "/projects" || p === "/rooms" || p === "/people" || p === "/waiting" || p === "/roles" || p === "/nodes" || p === "/findings" || p === "/recommendations") return { view: p.slice(1) } as Route;
  let m = /^\/p\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})$/.exec(p);
  if (m) return { view: "project", repo: m[1]! };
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
/** A role's page; a project's own role is under /in/OWNER/REPO. */
export const rolePath = (name: string, project?: string | null) => (project ? `/roles/${name}/in/${project}` : `/roles/${name}`);

export function go(to: string) {
  if (to === location.pathname) return;
  history.pushState(null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
}

/** The current path; follows links and the back button. */
export function usePath(): string {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  return path;
}
