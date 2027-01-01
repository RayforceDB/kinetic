import { keepPreviousData, QueryClient, useQuery } from "@tanstack/react-query";
import { call, currentState, HubError, onStale, signedAt, watchState, whenLive } from "./hub";

// What a view reads from the hub, current while it is on the screen. The board tells the hub which reads it shows (watch);
// the hub says when one of them may have another answer (stale), and it is asked for again. Nobody polls and nobody
// refreshes. Rooms, tasks and what waits on the viewer come as events instead (hub.ts).

export const queries = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, gcTime: 10 * 60_000, retry: false, networkMode: "always" } },
});

type Key = readonly ["hub", string, Record<string, unknown>];
const cache = queries.getQueryCache();
const ids = new Map<string, number>(); // a read's hash -> what the hub calls it
let last = 0;
let said = ""; // the reads the hub knows of, on this connection
const owed = new Set<string>(); // went stale while its answer was on the way: that answer may be from before

const ofHub = (k: readonly unknown[]): k is Key => k[0] === "hub";
const again = (hash: string) => {
  const q = cache.get(hash);
  if (!q) return;
  if (q.state.fetchStatus === "fetching") { owed.add(hash); return; }
  // Out of sight it waits: the page asks when somebody looks (the client's own focus handling).
  void queries.invalidateQueries({ queryKey: q.queryKey, exact: true, refetchType: document.hidden ? "none" : "active" });
};

/** Tells the hub what the board shows. asked: a read about to go out, so that nothing falls between its answer and the watch. */
function tell(asked?: string) {
  const since = signedAt();
  if (!since) return;
  const reads = cache.getAll().filter((q) => ofHub(q.queryKey) && (q.isActive() || q.queryHash === asked)).slice(0, 64).map((q) => {
    const [, method, params] = q.queryKey as unknown as Key;
    let id = ids.get(q.queryHash);
    if (id === undefined) ids.set(q.queryHash, (id = ++last));
    return { id, method, params, hash: q.queryHash };
  }).sort((a, b) => a.id - b.id);
  // A new connection knows of none.
  const now = `${since}:${reads.map((r) => r.id).join()}`;
  if (now === said) return;
  said = now;
  const shown = new Set(reads.map((r) => r.hash));
  // No longer watched: what is kept of it is shown at once when it is opened again, and asked for anew.
  for (const hash of ids.keys()) if (!shown.has(hash)) {
    ids.delete(hash);
    const q = cache.get(hash);
    if (q) void queries.invalidateQueries({ queryKey: q.queryKey, exact: true, refetchType: "none" });
  }
  call("watch", { reads: reads.map(({ id, method, params }) => ({ id, method, params })) }).catch(() => { said = ""; });
}

let telling: ReturnType<typeof setTimeout> | null = null;
const tellSoon = () => { telling ??= setTimeout(() => { telling = null; tell(); }, 50); };

async function read<T>(key: Key, params: Record<string, unknown>): Promise<T> {
  const hash = JSON.stringify(key);
  await whenLive();
  tell(hash);
  try { return await call<T>(key[1], params); }
  finally { if (owed.delete(hash)) setTimeout(() => again(hash)); }
}

/** Started once by main.tsx. */
export function keepCurrent() {
  cache.subscribe((e) => { if (e.type === "observerAdded" || e.type === "observerRemoved" || e.type === "observerOptionsUpdated") tellSoon(); });
  onStale((stale) => { const now = new Set(stale); for (const [hash, id] of ids) if (now.has(id)) again(hash); });
  let live = false, who: string | null | undefined, maintains = "";
  watchState(() => {
    const s = currentState(), up = s.status === "live";
    if (!s.ready) return;
    const me = s.viewer.login ?? null, mine = `${s.viewer.operator} ${s.viewer.maintains.join()}`;
    // Somebody else's now: nothing that was read is for them.
    if (who !== undefined && who !== me) queries.clear();
    const moved = mine !== maintains;
    // Connected again: what was read before this connection may have changed unheard, and what is being read was asked for on it.
    // GitHub's late word on what the viewer maintains: every answer may be another.
    if (up && (!live || moved)) {
      tell();
      for (const q of cache.getAll()) if (moved || (q.state.fetchStatus !== "fetching" && q.state.dataUpdatedAt < signedAt())) again(q.queryHash);
    }
    live = up; who = me; maintains = mine;
  });
}

/** A read of the hub, current while the view is there. params: plain values only. keep: show the last answer while another one is read.
 * ask: what to ask with where that follows the time; params still name the read.
 * poll: for what the hub cannot tell a change of: how soon to ask again, in ms, while the page is in sight. */
export function useHubQuery<T>(method: string, params: Record<string, unknown> = {}, { enabled = true, keep = false, ask, poll }: { enabled?: boolean; keep?: boolean; ask?: () => Record<string, unknown>; poll?: (data: T | undefined) => number } = {}) {
  const key: Key = ["hub", method, params];
  const q = useQuery<unknown, HubError>({
    queryKey: key, queryKeyHashFn: (k) => JSON.stringify(k), queryFn: () => read<unknown>(key, ask?.() ?? params), enabled,
    ...(keep ? { placeholderData: keepPreviousData } : {}),
    ...(poll ? { refetchInterval: (q: { state: { data: unknown } }) => poll(q.state.data as T | undefined) } : {}),
  }, queries);
  const data = enabled ? (q.data as T | undefined) ?? null : null;
  return {
    data,
    error: q.error ? (q.error instanceof HubError ? q.error.message : "Could not reach the hub") : "",
    failure: q.error ?? null,
    /** Asks again now, after a change made here: settles with the new answer. */
    reload: () => q.refetch().then(() => undefined),
    /** Puts what the board already knows into the answer shown. */
    change: (fn: (old: T) => T) => queries.setQueryData<T>(key, (old) => (old === undefined ? old : fn(old))),
  };
}

/** A read of the hub's public API (/api/v1), watched by what it is called in the hub's table (live.ts). null: there is none. */
export function useApiQuery<T>(watched: string, path: string): T | null | undefined {
  const key: Key = ["hub", watched, { path }];
  return useQuery<T | null>({
    queryKey: key, queryKeyHashFn: (k) => JSON.stringify(k),
    queryFn: async () => { await whenLive(); tell(JSON.stringify(key)); const r = await fetch(`${KINETIC_API}${path}`); return r.ok ? ((await r.json()) as T) : null; },
  }, queries).data;
}
