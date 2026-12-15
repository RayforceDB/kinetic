import { useCallback, useEffect, useRef, useState } from "react";
import { ApiShapeError } from "./api";
import { apiUrl } from "./base";

/** The hub could not be reached at all (offline, not deployed yet, or down). */
export class Unreachable extends Error {}

export type Load<T> =
  | { status: "loading" }
  | { status: "error"; message: string; offline: boolean }
  | { status: "ok"; data: T };

async function get<T>(path: string, parse: (raw: unknown) => T, signal: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(apiUrl(path), { signal, headers: { accept: "application/json" } });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new Unreachable("The Kinetic hub can't be reached right now.");
  }
  if (res.status === 404) throw new Error("Not found.");
  if (res.status === 502 || res.status === 503 || res.status === 504)
    throw new Unreachable("The Kinetic hub can't be reached right now.");
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new ApiShapeError("The server response was not valid JSON.");
  }
  return parse(raw);
}

const failed = (e: unknown) => ({
  status: "error" as const,
  message: e instanceof Error ? e.message : "Something went wrong.",
  offline: e instanceof Unreachable,
});

/** Loads one API endpoint ("/stats"); reloads when the path changes or retry() is called. */
export function useApi<T>(path: string, parse: (raw: unknown) => T) {
  const [state, setState] = useState<Load<T>>({ status: "loading" });
  const [tick, setTick] = useState(0);
  const parseRef = useRef(parse);
  parseRef.current = parse;
  useEffect(() => {
    const ctl = new AbortController();
    setState({ status: "loading" });
    get(path, (r) => parseRef.current(r), ctl.signal).then(
      (data) => setState({ status: "ok", data }),
      (e) => {
        if (!ctl.signal.aborted) setState(failed(e));
      },
    );
    return () => ctl.abort();
  }, [path, tick]);
  const retry = useCallback(() => setTick((t) => t + 1), []);
  return { state, retry };
}

export interface PageData<T> {
  items: T[];
  next: string | null;
}

/** Cursor-paged list: `base` is the endpoint with filters; more() appends the next page. */
export function usePaged<T>(base: string, parse: (raw: unknown) => PageData<T>) {
  const [state, setState] = useState<Load<PageData<T>>>({ status: "loading" });
  const [more, setMore] = useState<"idle" | "loading" | "error">("idle");
  const [tick, setTick] = useState(0);
  const parseRef = useRef(parse);
  parseRef.current = parse;
  const stateRef = useRef(state);
  stateRef.current = state;
  const sep = base.includes("?") ? "&" : "?";
  useEffect(() => {
    const ctl = new AbortController();
    setState({ status: "loading" });
    setMore("idle");
    get(base, (r) => parseRef.current(r), ctl.signal).then(
      (data) => setState({ status: "ok", data }),
      (e) => {
        if (!ctl.signal.aborted) setState(failed(e));
      },
    );
    return () => ctl.abort();
  }, [base, tick]);
  const loadMore = useCallback(() => {
    const cur = stateRef.current;
    if (cur.status !== "ok" || cur.data.next === null) return;
    const cursor = cur.data.next;
    setMore("loading");
    get(`${base}${sep}cursor=${encodeURIComponent(cursor)}`, (r) => parseRef.current(r), new AbortController().signal).then(
      (page) => {
        setState((s) =>
          s.status === "ok" && s.data.next === cursor
            ? { status: "ok", data: { items: [...s.data.items, ...page.items], next: page.next } }
            : s,
        );
        setMore("idle");
      },
      () => setMore("error"),
    );
  }, [base, sep]);
  const retry = useCallback(() => setTick((t) => t + 1), []);
  return { state, more, loadMore, retry };
}
