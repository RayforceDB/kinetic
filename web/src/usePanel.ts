import { useEffect, useRef, useState } from "react";
import { parseSnapshot } from "./parse";
import type { Snapshot } from "./types";

export const POLL_MS = 5_000;
const TIMEOUT_MS = 4_500;
/** Beyond this age (three polls) a snapshot is no longer presented as current. */
export const FRESH_MS = 15_000;

export type ProblemKind =
  | "offline"
  | "auth"
  | "forbidden"
  | "unavailable"
  | "timeout"
  | "network"
  | "http"
  | "invalid";
export interface Problem {
  kind: ProblemKind;
  detail: string;
}

export interface PanelState {
  snap: Snapshot | null;
  /** performance.now() when snap arrived. */
  receivedAt: number;
  problem: Problem | null;
  failures: number;
}

const initial: PanelState = {
  snap: null,
  receivedAt: 0,
  problem: null,
  failures: 0,
};

function httpProblem(status: number): Problem {
  if (status === 401)
    return {
      kind: "auth",
      detail: "Sign-in required. Reload the page to authenticate.",
    };
  if (status === 403)
    return {
      kind: "forbidden",
      detail: "The panel server refused this request (403).",
    };
  if (status === 503)
    return {
      kind: "unavailable",
      detail: "The controller ledger could not be read (503).",
    };
  return { kind: "http", detail: `The panel server answered ${status}.` };
}

export function usePanel(): PanelState {
  const [state, setState] = useState<PanelState>(initial);
  const lastAttempt = useRef(0);

  useEffect(() => {
    let timer = 0;
    let disposed = false;
    let inFlight: AbortController | null = null;

    const schedule = (delay: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(poll, delay);
    };

    const fail = (problem: Problem) => {
      setState((s) => ({ ...s, problem, failures: s.failures + 1 }));
    };

    async function poll() {
      if (disposed || inFlight) return;
      lastAttempt.current = performance.now();
      if (!navigator.onLine) {
        fail({ kind: "offline", detail: "This device is offline." });
        schedule(POLL_MS);
        return;
      }
      const ctrl = new AbortController();
      inFlight = ctrl;
      const kill = window.setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      try {
        // Resolve against the origin: a page URL carrying userinfo would make a relative fetch throw.
        const res = await fetch(new URL("/api/status", location.origin), {
          cache: "no-store",
          credentials: "same-origin",
          headers: { Accept: "application/json" },
          signal: ctrl.signal,
        });
        if (!res.ok) {
          fail(httpProblem(res.status));
          return;
        }
        let body: unknown;
        try {
          body = await res.json();
        } catch {
          fail({
            kind: "invalid",
            detail: "The status response was not valid JSON.",
          });
          return;
        }
        let snap: Snapshot;
        try {
          snap = parseSnapshot(body);
        } catch (e) {
          fail({
            kind: "invalid",
            detail:
              e instanceof Error
                ? e.message
                : "The status response was malformed.",
          });
          return;
        }
        if (!disposed)
          setState({
            snap,
            receivedAt: performance.now(),
            problem: null,
            failures: 0,
          });
      } catch {
        if (disposed) return;
        fail(
          ctrl.signal.aborted
            ? {
                kind: "timeout",
                detail: "The panel server did not answer in time.",
              }
            : {
                kind: "network",
                detail: "The panel server could not be reached.",
              },
        );
      } finally {
        window.clearTimeout(kill);
        inFlight = null;
        if (!disposed) schedule(POLL_MS);
      }
    }

    const wake = () => {
      if (
        document.visibilityState === "visible" &&
        performance.now() - lastAttempt.current >= POLL_MS
      )
        schedule(0);
    };
    const online = () => schedule(0);
    const offline = () =>
      fail({ kind: "offline", detail: "This device is offline." });

    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    schedule(0);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      inFlight?.abort();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }, []);

  return state;
}

/** Re-renders every `ms` and returns performance.now(). */
export function useTick(ms = 1000): number {
  const [t, setT] = useState(() => performance.now());
  useEffect(() => {
    const id = window.setInterval(() => setT(performance.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return t;
}
