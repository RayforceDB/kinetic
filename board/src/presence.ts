import type { Acted, LeadStatus, LeadTurn, Message } from "./types";

// Who prepares an answer in a room now (HUB.md, Who prepares an answer). Neither React nor the browser here: the tests use it.

export type Writer = { who: "lead" | "advisor" | "person"; login?: string; doing: string | null; seqs: number[] };
type Known = { lead: boolean; leadStatus: LeadStatus | null; leadTurn: LeadTurn | null; leadActivity: Acted | null; advisorActivity: Acted | null; typing: Map<string, Map<string, number>> };

/** So long after its last step a mind that said nothing of its turn is taken to be still at it. */
const AT_IT = 3 * 60_000;
const NOW = 60_000;
/** How long a person who pressed a key counts as writing. */
export const TYPING = 6000;

const steps: [RegExp, string][] = [
  [/^(room_post|room_ask|ask)$/, "writing"], [/^(room|rooms)_/, "reading the conversation"], [/^(draft|pr|prs|patch)_/, "looking at the change"], [/^task_patch/, "looking at the change"],
  [/^(task|tasks|attempt)_/, "looking at the work"], [/^(item|items|issue)_/, "reading the issue"], [/^(node|nodes)_/, "looking at the nodes"], [/^(memory|note|notes|decisions)/, "looking in its notes"],
  [/^(role|roles|rule|rules)_/, "looking at the roles"], [/^(backlog|capacity|metrics|lead_)/, "looking at what stands"], [/^(project|projects|hub)_/, "looking at the hub"],
];
/** A tool's name as what is done with it. */
export const doing = (tool: string): string => steps.find(([re]) => re.test(tool))?.[1] ?? tool.replace(/_/g, " ");
const lately = (a: Acted | null, now: number) => (a && now - a.at < NOW ? doing(a.tool) : null);

const leadSaid = (m: Message) => (m.from.kind === "lead" || m.from.kind === "brain") && m.from.scope !== "operator" && m.from.name !== "hub";
const advisorSaid = (m: Message) => m.from.kind === "advisor";

/** The last message for one of the two that neither was answered nor is followed by a word of its own. */
function open(messages: Message[], said: (m: Message) => boolean, to: (m: Message) => boolean): Message | null {
  const last = messages.findLast((m) => to(m) || said(m));
  return last && !said(last) ? last : null;
}

export function preparing(s: Known, room: string, messages: Message[], now: number): Writer[] {
  const out: Writer[] = [], by = new Map(messages.map((m) => [m.seq, m]));
  if (s.lead && s.leadStatus?.state !== "unavailable") {
    const word = messages.findLast(leadSaid)?.seq ?? 0;
    const turn = s.leadTurn?.messages.filter((m) => m.room === room && m.seq > word).map((m) => m.seq) ?? [];
    const old = s.leadTurn === null ? open(messages, leadSaid, (m) => !!m.for) : null, act = s.leadActivity;
    if (turn.length) out.push({ who: "lead", doing: lately(act, now), seqs: turn });
    else if (old && act && act.at > old.ts && now - act.at < AT_IT) out.push({ who: "lead", doing: lately(act, now), seqs: [old.seq] });
  }
  const a = s.advisorActivity;
  const asked = open(messages, advisorSaid, (m) => !advisorSaid(m) && (m.mentions.includes("advisor") || (m.reply_to !== undefined && by.get(m.reply_to)?.from.kind === "advisor")));
  if (asked && a && a.at > asked.ts && now - a.at < AT_IT) out.push({ who: "advisor", doing: lately(a, now), seqs: [asked.seq] });
  for (const [login, at] of s.typing.get(room) ?? []) {
    // What they wrote is here: they no longer write it.
    const said = messages.findLast((m) => m.from.kind === "person" && m.from.login === login)?.ts ?? 0;
    if (now - at < TYPING && said < at) out.push({ who: "person", login, doing: null, seqs: [] });
  }
  return out;
}

/** What the lead and the advisor do in general, for the head of their room. */
export function mood(s: Known & { ready: boolean }, now: number): { lead: "answering" | "listening" | "away" | "stuck"; advisor: "working" | "here" | null } {
  const a = s.advisorActivity ? now - s.advisorActivity.at : Infinity;
  return {
    lead: !s.lead ? "away" : s.leadStatus?.state === "unavailable" ? "stuck" : s.leadTurn?.messages.length || (s.leadActivity && now - s.leadActivity.at < NOW) ? "answering" : "listening",
    advisor: a < NOW ? "working" : a < 30 * 60_000 ? "here" : null,
  };
}
