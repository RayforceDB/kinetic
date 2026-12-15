// How the Nodes view and a person's page lay out nodes. A person who reinstalled or moved to another
// computer leaves offline nodes behind: once they have a node online, their offline nodes not seen
// for over an hour are folded under "N earlier nodes" instead of standing beside the live one as
// peers. Nodes the hub says were replaced (a reinstall on the same machine) or forgotten go apart.

/** How long an offline node stays a peer of its owner's online one. */
export const EARLIER_MS = 3600_000;

type Groupable = { pin: string; login: string | null; online: boolean; seen_at: number; replaced_by?: string | null; forgotten_at?: number | null };

export function groupNodes<T extends Groupable>(list: readonly T[], now: number): { online: T[]; offline: T[]; earlier: T[]; replaced: T[] } {
  const gone = (n: T) => !!n.replaced_by || !!n.forgotten_at;
  const live = new Set(list.filter((n) => n.online && !gone(n) && n.login).map((n) => n.login!.toLowerCase()));
  const out = { online: [] as T[], offline: [] as T[], earlier: [] as T[], replaced: [] as T[] };
  for (const n of list) {
    if (n.online) out.online.push(n);
    else if (gone(n)) out.replaced.push(n);
    else if (n.login && live.has(n.login.toLowerCase()) && now - n.seen_at > EARLIER_MS) out.earlier.push(n);
    else out.offline.push(n);
  }
  return out;
}
