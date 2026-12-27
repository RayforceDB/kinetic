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

type Stated = { online: boolean; hold: boolean; paused: boolean; agents: number; running: readonly unknown[]; agents_detail: readonly { state: string }[]; update_available?: boolean };
export type NodeState = "working" | "free" | "paused" | "quota" | "held" | "offline";
/** One status per node, each with its own colour: working, free, not taking work, out of quota, held, offline. */
export function nodeState(n: Stated): NodeState {
  if (!n.online) return "offline";
  if (n.hold) return "held";
  if (n.running.length > 0) return "working";
  const enabled = n.agents_detail.filter((a) => a.state !== "disabled" && a.state !== "missing");
  if (enabled.length > 0 && enabled.every((a) => a.state === "quota")) return "quota";
  if (n.agents === 0 || n.paused) return "paused";
  return "free";
}

const FIRST: NodeState[] = ["held", "quota", "paused", "working", "free", "offline"];
/** The nodes with something to see to first, then the working and the free ones; as they came within each. */
export const nodesByNeed = <T extends Stated>(list: readonly T[]): T[] => [...list].sort((a, b) => FIRST.indexOf(nodeState(a)) - FIRST.indexOf(nodeState(b)));

const SAID: [NodeState, string][] = [["working", "working"], ["free", "free"], ["paused", "taking no work"], ["quota", "out of quota"], ["held", "held"]];
/** The nodes online in one line: "14 online · 9 working · 5 free · 3 can update". */
export function nodesLine(online: readonly Stated[]): string {
  const n = (st: NodeState) => online.filter((x) => nodeState(x) === st).length, update = online.filter((x) => x.update_available).length;
  return [`${online.length} online`, ...SAID.flatMap(([st, said]) => (n(st) ? [`${n(st)} ${said}`] : [])), ...(update ? [`${update} can update`] : [])].join(" · ");
}
