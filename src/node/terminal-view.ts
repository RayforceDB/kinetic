// Pure ANSI renderer for the live node manager. No I/O, no dependencies.
// render() returns exactly `height` lines (joined by "\n", no trailing newline),
// each exactly `width` display columns, so a caller can redraw with "\x1b[H" + frame.

export type Agent = { name: string; state: string; limit: number; held: number };
// repo, number, part, role and elapsed (seconds) are optional: when any job carries a role or an
// elapsed time, the jobs table gains ROLE and TIME columns, and repo#number replaces the title.
export type Job = {
  id: string; agent: string; title: string; state: string;
  repo?: string; number?: number; part?: string; role?: string; elapsed?: number;
};
// Contributor limits as the header shows them. hours is "HH:MM-HH:MM" or null for any time.
export type LimitsView = { hours: string | null; inside: boolean; today: number; cap: number | null };
// The projects this node gives to: every registered project, or a chosen list.
export type ScopeView = { mode: 'all' } | { mode: 'list'; repos: string[] };
export type ActivityView = { time: string; kind: string; text: string };
export type ContributionView = { today: number; week: number; total: number };
// An inline text prompt shown in place of the message line, with an optional hint.
export type PromptView = { label: string; value: string; hint?: string };
// Opt-in to tool-free public project tasks, one row per role. `on` is the persisted choice.
export type Project = { role: string; label: string; on: boolean };
export type View = {
  node: string;
  connection: string;
  agents: Agent[];
  jobs: Job[];
  // Optional: public task opt-in rows, shown between agents and jobs. When given, the O key
  // appears in the legend and `selected` counts these rows after the agents.
  projects?: Project[];
  selected: number; // index into agents, then projects, then jobs
  message: string;
  // Optional: shortcut labels (as shown in the legend, e.g. 'A', '+/-') that act on the
  // current selection. When given, every other action key is dimmed. ↑↓ and Q are always on.
  enabled?: string[];
  // Optional: a pairing code. It is shown on its own line(s) directly under the header and is
  // never truncated: at narrow widths it wraps, and it outranks everything else on screen.
  code?: string;
  // Optional richer state. Each is shown only when given, so older callers render as before.
  login?: string; // the paired GitHub account, shown as @login
  // The connection category (online, connecting, not-paired, or a NodeError kind) picks its colour.
  connectionKind?: string;
  limits?: LimitsView;
  scope?: ScopeView; // adds the PROJECTS section and the J key
  activity?: ActivityView[]; // oldest first; the most recent that fit are shown
  contribution?: ContributionView;
  help?: boolean; // when defined, the ? key is listed; when true, the help overlay replaces the body
  prompt?: PromptView;
};

type Seg = readonly [style: string, text: string];

// 256-colour palette: one cool accent, three status hues, a grey ramp.
const S = {
  badge: '1;38;5;16;48;5;80',
  bar: '48;5;235',
  sel: '48;5;237',
  accent: '38;5;80',
  key: '1;38;5;80',
  strong: '1;38;5;255',
  text: '38;5;252',
  muted: '38;5;246',
  faint: '38;5;240',
  rule: '38;5;238',
  good: '38;5;114',
  info: '38;5;75',
  warn: '38;5;221',
  bad: '38;5;203',
};

const MAX_COLS = 4096;
const MAX_ROWS = 2048;
const MAX_TEXT = 4096;

// ---------- text safety and width ----------

const SPACE = /[\t\n\v\f\r\u0085\u2028\u2029]/u;
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}]/u; // C0/C1 controls (incl. ESC, CSI), bidi/format chars, lone surrogates
const ZERO = /[\p{Mn}\p{Me}\u200b\u200d\ufe0e]/u;
const EMOJI = /\p{Emoji_Presentation}/u;
const WIDE: readonly [number, number][] = [
  [0x1100, 0x115f], [0x2329, 0x232a], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf],
  [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff],
  [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x16fe0, 0x16fe4],
  [0x17000, 0x18cff], [0x1b000, 0x1b2ff], [0x1f200, 0x1f2ff], [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff], [0x20000, 0x2fffd], [0x30000, 0x3fffd],
];

/** Turns any value into single-line printable text. Unsafe characters become a visible "?". */
export function clean(value: unknown): string {
  const s = typeof value === 'string' ? value
    : typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean' ? String(value) : '';
  let out = '';
  let n = 0;
  for (const ch of s) {
    if (++n > MAX_TEXT) break;
    if (SPACE.test(ch)) out += ' ';
    else if (ch !== '\u200d' && UNSAFE.test(ch)) out += '?';
    else out += ch;
  }
  return out.replace(/ {2,}/g, ' ').trim();
}

// Errs on the wide side: an over-estimate leaves a gap, an under-estimate would overflow.
function charWidth(ch: string): number {
  const cp = ch.codePointAt(0)!;
  if (cp === 0xfe0f) return 1;
  if (ZERO.test(ch)) return 0;
  if (EMOJI.test(ch)) return 2;
  for (const [a, b] of WIDE) if (cp >= a && cp <= b) return 2;
  return 1;
}

export function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += charWidth(ch);
  return w;
}

const segWidth = (segs: readonly Seg[]) => segs.reduce((a, [, t]) => a + displayWidth(t), 0);

/** Pads or truncates (with an ellipsis) to exactly `w` columns. */
function fit(segs: readonly Seg[], w: number, align: 'left' | 'right' = 'left'): Seg[] {
  if (w <= 0) return [];
  const total = segWidth(segs);
  if (total <= w) {
    const pad: Seg = ['', ' '.repeat(w - total)];
    return align === 'right' ? [pad, ...segs] : [...segs, pad];
  }
  const out: Seg[] = [];
  let used = 0;
  outer: for (const [style, text] of segs) {
    let acc = '';
    for (const ch of text) {
      const cw = charWidth(ch);
      if (used + cw > w - 1) {
        out.push([style, acc + '…']);
        used += 1;
        break outer;
      }
      acc += ch;
      used += cw;
    }
    if (acc) out.push([style, acc]);
  }
  if (used < w) out.push(['', ' '.repeat(w - used)]);
  return out;
}

function emit(segs: readonly Seg[], bg = ''): string {
  let s = '';
  for (const [style, text] of segs) {
    if (!text) continue;
    const codes = [bg, style].filter(Boolean).join(';');
    s += `\x1b[0${codes ? ';' + codes : ''}m${text}`;
  }
  return s + '\x1b[0m';
}

// ---------- domain helpers ----------

type Tone = { style: string; glyph: string };

function tone(state: string): Tone {
  const s = state.toLowerCase();
  if (/unsupport|unauth|deauth|revok|fail|error|stop|disconn|offline|refus|cancel|reject|expir|denied|lost|dead|crash/.test(s))
    return { style: S.bad, glyph: '✕' };
  if (/pause|pend|queue|wait|connecting|busy|unconfirm|retry|hold|stale|degrad|draining/.test(s))
    return { style: S.warn, glyph: '●' };
  if (/inactive|idle/.test(s)) return { style: S.muted, glyph: '○' };
  if (/done|complete|verif|success|succeed|finish/.test(s)) return { style: S.good, glyph: '✓' };
  if (/run|active|online|connected|authori|ready|live|^ok$|work|granted|enabl/.test(s)) return { style: S.good, glyph: '●' };
  if (/assign|start|claim|reserv|submit|deliver|new|pair/.test(s)) return { style: S.info, glyph: '●' };
  return { style: S.muted, glyph: '○' };
}

function status(state: string, labelled: boolean): Seg[] {
  const t = tone(state);
  const label = state || 'unknown';
  return labelled ? [[t.style, t.glyph + ' '], [t.style, label]] : [[t.style, t.glyph]];
}

const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0);

function meter(held: number, limit: number, cells: number): Seg[] {
  if (limit <= 0) return [];
  const n = Math.min(limit, cells);
  const over = held > limit;
  let filled = limit <= cells ? Math.min(held, limit) : Math.round((Math.min(held, limit) / limit) * cells);
  if (held > 0 && filled === 0) filled = 1;
  return [[over ? S.warn : S.accent, '━'.repeat(filled)], [S.rule, '─'.repeat(n - filled)]];
}

// A row is cells laid out in fixed columns; one column flexes to fill the rest.
type Col = { w: number; align?: 'left' | 'right' };
function columns(cells: Seg[][], cols: Col[]): Seg[] {
  const out: Seg[] = [];
  cells.forEach((cell, i) => {
    if (i > 0) out.push(['', '  ']);
    out.push(...fit(cell, cols[i]!.w, cols[i]!.align));
  });
  return out;
}

/** Picks the richest layout whose flexible column still gets `min` columns. */
function layout<T>(avail: number, variants: { fixed: number[]; min: number; data: T }[]) {
  for (const v of variants) {
    const flex = avail - v.fixed.reduce((a, b) => a + b, 0) - 2 * v.fixed.length;
    if (flex >= v.min || v === variants[variants.length - 1]) return { flex: Math.max(0, flex), ...v };
  }
  throw new Error('unreachable');
}

const longest = (xs: string[], min: number, max: number) =>
  Math.min(max, Math.max(min, ...xs.map(displayWidth)));

// ---------- sections ----------

type BodyLine = { segs: Seg[]; item?: number };

function agentLines(agents: Agent[], cw: number): BodyLine[] {
  const rows = agents.map(a => {
    const held = count(a.held), limit = count(a.limit);
    return { name: clean(a.name) || '(unnamed)', state: clean(a.state), held, limit, slots: `${held}/${limit}` };
  });
  const stateW = longest(rows.map(r => r.state), 5, 12) + 2;
  const numW = longest(rows.map(r => r.slots), 5, 11);
  const L = layout(cw, [
    { fixed: [stateW, 9 + numW], min: 12, data: { label: true, bar: true, slots: true } },
    { fixed: [stateW, numW], min: 10, data: { label: true, bar: false, slots: true } },
    { fixed: [1, numW], min: 4, data: { label: false, bar: false, slots: true } },
    { fixed: [1], min: 0, data: { label: false, bar: false, slots: false } },
  ]);
  const { label, bar, slots } = L.data;
  const cols: Col[] = [{ w: L.flex }, { w: L.fixed[0]! }];
  const head: Seg[][] = [[[S.key, 'AGENTS'], [S.faint, ` ${rows.length}`]], [[S.faint, label ? 'STATE' : '']]];
  if (slots) {
    cols.push({ w: L.fixed[1]!, align: 'right' });
    head.push([[S.faint, 'SLOTS']]);
  }
  const lines: BodyLine[] = [{ segs: columns(head, cols) }];
  if (!rows.length) lines.push({ segs: [[S.faint, 'No agents yet · press A to authorize one']] });
  rows.forEach((r, i) => {
    const cells: Seg[][] = [[[S.text, r.name]], status(r.state, label)];
    const num: Seg = [r.held > r.limit ? S.warn : S.muted, r.slots];
    if (slots) cells.push(bar ? [...meter(r.held, r.limit, 8), ...fit([num], numW + 1, 'right')] : [num]);
    lines.push({ segs: columns(cells, cols), item: i });
  });
  return lines;
}

/** Seconds as "42s", "12m 05s" or "3h 07m". */
export function elapsed(seconds: unknown): string {
  const t = count(seconds);
  if (t < 60) return `${t}s`;
  if (t < 3600) return `${Math.floor(t / 60)}m ${String(t % 60).padStart(2, '0')}s`;
  if (t < 360000) return `${Math.floor(t / 3600)}h ${String(Math.floor(t / 60) % 60).padStart(2, '0')}m`;
  return `${Math.floor(t / 86400)}d`;
}

function jobTarget(j: Job): string {
  const repo = clean(j.repo);
  if (!repo) return clean(j.title);
  const n = typeof j.number === 'number' && Number.isSafeInteger(j.number) && j.number > 0 ? `#${j.number}` : '';
  const part = clean(j.part);
  return `${repo}${n}${part ? (part.startsWith('step ') ? ` ${part}` : ` part ${part}`) : ''}`;
}

function jobLines(jobs: Job[], cw: number, offset: number): BodyLine[] {
  // Rich jobs carry a role or an elapsed time; they get ROLE and TIME columns.
  const rich = jobs.some(j => j.role !== undefined || j.elapsed !== undefined || j.repo !== undefined);
  const rows = jobs.map(j => ({
    id: clean(j.id) || '—', agent: clean(j.agent), title: jobTarget(j), state: clean(j.state),
    role: clean(j.role), time: j.elapsed === undefined ? '' : elapsed(j.elapsed),
  }));
  const title: Seg[] = [[S.key, 'JOBS'], [S.faint, ` ${rows.length}`]];
  const idW = Math.max(longest(rows.map(r => r.id), 4, 10), segWidth(title));
  const agentW = longest(rows.map(r => r.agent), 5, 14);
  const stateW = longest(rows.map(r => r.state), 5, 12) + 2;
  const roleW = longest(rows.map(r => r.role), 4, 8);
  const timeW = longest(rows.map(r => r.time), 4, 8);
  type Shape = { id: boolean; agent: boolean; label: boolean; role: boolean; time: boolean };
  const v = (fixed: number[], min: number, data: Shape) => ({ fixed, min, data });
  const L = rich
    ? layout(cw, [
      v([roleW, timeW, agentW, stateW], 18, { id: false, agent: true, label: true, role: true, time: true }),
      v([roleW, timeW, stateW], 14, { id: false, agent: false, label: true, role: true, time: true }),
      v([timeW, stateW], 12, { id: false, agent: false, label: true, role: false, time: true }),
      v([stateW], 10, { id: false, agent: false, label: true, role: false, time: false }),
      v([1], 0, { id: false, agent: false, label: false, role: false, time: false }),
    ])
    : layout(cw, [
      v([idW, agentW, stateW], 14, { id: true, agent: true, label: true, role: false, time: false }),
      v([idW, stateW], 12, { id: true, agent: false, label: true, role: false, time: false }),
      v([stateW], 10, { id: false, agent: false, label: true, role: false, time: false }),
      v([1], 0, { id: false, agent: false, label: false, role: false, time: false }),
    ]);
  const { id, agent, label, role, time } = L.data;
  const cols: Col[] = [];
  const head: Seg[][] = [];
  const add = (w: number, h: Seg[], align?: 'right') => { cols.push({ w, align }); head.push(h); };
  if (id) add(idW, title);
  add(L.flex, id ? [[S.faint, rich ? 'TASK' : 'TITLE']] : rich ? [...title, [S.faint, '  TASK']] : title);
  if (role) add(roleW, [[S.faint, 'ROLE']]);
  if (time) add(timeW, [[S.faint, 'TIME']], 'right');
  if (agent) add(agentW, [[S.faint, 'AGENT']]);
  add(label ? stateW : 1, [[S.faint, label ? 'STATE' : '']]);
  const lines: BodyLine[] = [{ segs: columns(head, cols) }];
  if (!rows.length) lines.push({ segs: [[S.faint, 'No jobs']] });
  rows.forEach((r, i) => {
    const cells: Seg[][] = [];
    if (id) cells.push([[S.muted, r.id]]);
    cells.push([[S.text, r.title || '(untitled)']]);
    if (role) cells.push([[S.muted, r.role]]);
    if (time) cells.push([[S.muted, r.time]]);
    if (agent) cells.push([[S.muted, r.agent]]);
    cells.push(status(r.state, label));
    lines.push({ segs: columns(cells, cols), item: offset + i });
  });
  return lines;
}

function scopeLines(scope: ScopeView, cw: number): BodyLine[] {
  const title: Seg[] = [[S.key, 'PROJECTS']];
  const hint: Seg[] = cw >= 40 ? [[S.faint, '  J to choose']] : [];
  if (scope.mode !== 'list')
    return [{ segs: fit([...title, ['', ' '], [S.text, 'all registered projects'], ...hint], cw) }];
  const repos = (Array.isArray(scope.repos) ? scope.repos : []).map(clean).filter(Boolean);
  if (!repos.length)
    return [{ segs: fit([...title, ['', ' '], [S.warn, 'none · open work is off'], ...hint], cw) }];
  // One line when the whole list fits beside the title.
  const inline: Seg[] = [...title, ['', ' '], ...repos.flatMap((r, i): Seg[] => i ? [[S.faint, ' · '], [S.text, r]] : [[S.text, r]]), ...hint];
  if (segWidth(inline) <= cw) return [{ segs: fit(inline, cw) }];
  const lines: BodyLine[] = [{ segs: fit([...title, [S.faint, ` ${repos.length} chosen`], ...hint], cw) }];
  // A long list wraps several names to a line rather than taking a line each.
  let acc: Seg[] = [];
  for (const repo of repos) {
    const next: Seg[] = [...acc, ...(acc.length ? [[S.faint, ' · '] as Seg] : []), [S.text, repo]];
    if (acc.length && segWidth(next) > cw) { lines.push({ segs: fit(acc, cw) }); acc = [[S.text, repo]]; }
    else acc = next;
  }
  if (acc.length) lines.push({ segs: fit(acc, cw) });
  return lines;
}

const ACTIVITY: Record<string, Tone> = {
  started: { style: S.info, glyph: '▶' },
  finished: { style: S.good, glyph: '✓' },
  failed: { style: S.bad, glyph: '✕' },
  declined: { style: S.warn, glyph: '⊘' },
  delivered: { style: S.accent, glyph: '↑' },
  connection: { style: S.muted, glyph: '◆' },
  resumed: { style: S.info, glyph: '↻' },
  checkpoint: { style: S.good, glyph: '•' },
  'handed-off': { style: S.warn, glyph: '⇢' },
};

/** The newest `n` events, oldest first, under a title. */
function activityLines(events: ActivityView[], cw: number, n: number): BodyLine[] {
  const shown = n > 0 ? events.slice(-n) : [];
  const lines: BodyLine[] = [{ segs: fit([[S.key, 'ACTIVITY'], [S.faint, ` last ${shown.length}`]], cw) }];
  if (!events.length) lines.push({ segs: fit([[S.faint, 'Nothing yet this session']], cw) });
  // Times line up even when older entries carry a date.
  const tw = longest(shown.map(e => clean(e.time)), 0, 16);
  for (const e of shown) {
    const kind = clean(e.kind);
    const t = ACTIVITY[kind] ?? { style: S.muted, glyph: '·' };
    const time = clean(e.time);
    const segs: Seg[] = [[S.faint, time + ' '.repeat(Math.max(0, tw - displayWidth(time))) + ' '], [t.style, t.glyph + ' ']];
    if (cw >= 44) segs.push([t.style, kind.padEnd(11)]);
    segs.push([S.text, clean(e.text)]);
    lines.push({ segs: fit(segs, cw) });
  }
  return lines;
}

function contributionLines(c: ContributionView, cw: number): BodyLine[] {
  const n = (label: string, v: unknown): Seg[] => [[S.strong, String(count(v))], [S.muted, ` ${label}`]];
  const sep: Seg = [S.faint, ' · '];
  const full: Seg[] = [[S.key, 'YOUR CONTRIBUTION'], ['', '  '], ...n('today', c.today), sep, ...n('7 days', c.week), sep, ...n('all time', c.total)];
  if (segWidth(full) <= cw) return [{ segs: fit(full, cw) }];
  return [
    { segs: fit([[S.key, 'YOUR CONTRIBUTION']], cw) },
    { segs: fit([...n('today', c.today), sep, ...n('7d', c.week), sep, ...n('all', c.total)], cw) },
  ];
}

function projectLines(projects: Project[], cw: number, offset: number): BodyLine[] {
  const rows = projects.map(p => ({ label: clean(p.label) || clean(p.role) || '(unnamed)', on: p.on === true }));
  const on = rows.filter(r => r.on).length;
  const L = layout(cw, [
    { fixed: [5], min: 10, data: { label: true } },
    { fixed: [1], min: 0, data: { label: false } },
  ]);
  const { label } = L.data;
  const cols: Col[] = [{ w: L.flex }, { w: L.fixed[0]! }];
  const title: Seg[] = [[S.key, 'PUBLIC TASKS'], [S.faint, ` ${on}/${rows.length} on · tool-free · public repos`]];
  const lines: BodyLine[] = [{ segs: columns([title, [[S.faint, label ? 'OPT' : '']]], cols) }];
  rows.forEach((r, i) => {
    const state: Seg[] = r.on ? [[S.good, label ? '● On' : '●']] : [[S.muted, label ? '○ Off' : '○']];
    lines.push({ segs: columns([[[S.text, r.label]], state], cols), item: offset + i });
  });
  return lines;
}

// ---------- chrome ----------

// One colour per connection category, so a glance tells waiting from broken.
const CONNECTION: Record<string, Tone> = {
  online: { style: S.good, glyph: '●' },
  connecting: { style: S.info, glyph: '●' },
  'not-paired': { style: S.warn, glyph: '○' },
  'unknown-device': { style: S.warn, glyph: '○' },
  offline: { style: S.bad, glyph: '✕' },
  unavailable: { style: S.warn, glyph: '▲' },
  'rate-limited': { style: S.warn, glyph: '▲' },
  clock: { style: S.warn, glyph: '▲' },
  'invalid-offer': { style: S.warn, glyph: '▲' },
  denied: { style: S.bad, glyph: '✕' },
  'too-large': { style: S.bad, glyph: '✕' },
  keychain: { style: S.bad, glyph: '✕' },
  error: { style: S.bad, glyph: '✕' },
};

function connectionSegs(connection: string, kind: string, labelled: boolean): Seg[] {
  const t = Object.hasOwn(CONNECTION, kind) ? CONNECTION[kind]! : undefined;
  if (!t) return status(connection || 'unknown', labelled);
  return labelled ? [[t.style, t.glyph + ' '], [t.style, connection || kind]] : [[t.style, t.glyph]];
}

function header(node: string, connection: string, w: number, login = '', kind = '', blocked = ''): Seg[] {
  const full = connectionSegs(connection, kind, true);
  const conn = fit(full, Math.min(segWidth(full), Math.max(8, Math.floor(w / 3))));
  const connW = segWidth(conn);
  const badge: Seg = [S.badge, ' KINETIC '];
  const who: Seg[] = login ? [[S.faint, ' · '], [S.accent, '@' + login]] : [];
  const name: Seg[] = node ? [[S.faint, 'node '], [S.strong, node], ...who] : [[S.faint, 'no node'], ...who];
  // When limits stop new work and there is no status line, the header still says so.
  const flag: Seg[] = blocked ? [[S.warn, blocked], ['', '  ']] : [];
  const flagW = segWidth(flag);
  if (w >= 9 + 2 + 8 + 2 + connW + flagW + 1) return [...fit([badge, ['', '  '], ...name], w - connW - flagW - 1), ...flag, ...conn, ['', ' ']];
  if (w >= 9 + 2 + 8 + 2 + connW + 1) return [...fit([badge, ['', '  '], ...name], w - connW - 1), ...conn, ['', ' ']];
  if (w >= 2 + 4 + 1 + connW) return [...fit([[S.accent, '◆ '], [S.strong, node || '—']], w - connW - 1), ['', ' '], ...conn];
  return fit([[S.accent, '◆ '], ...connectionSegs(connection, kind, false), ['', ' '], [S.strong, node || '—']], w);
}

/** What stops new work right now, if anything: outside active hours, or the daily cap reached. */
function blockedBy(l: LimitsView | undefined): string {
  if (!l) return '';
  if (l.inside === false) return 'outside active hours';
  const cap = count(l.cap);
  if (cap && count(l.today) >= cap) return 'daily cap reached';
  return '';
}

/** The limits status line under the header. */
function limitsLine(l: LimitsView, w: number): Seg[] {
  const hours = clean(l.hours);
  const cap = count(l.cap), today = count(l.today);
  const capped = cap > 0 && today >= cap;
  const segs: Seg[] = [['', ' '], [S.muted, 'Active hours ']];
  if (!hours) segs.push([S.text, 'any time']);
  else segs.push([S.text, hours], [S.faint, ' · '], l.inside === false ? [S.warn, '○ outside · no new work'] : [S.good, '● inside']);
  segs.push([S.faint, '   '], [S.muted, 'Today '], [capped ? S.warn : S.text, cap ? `${today}/${cap} tasks` : `${today} tasks`]);
  segs.push(cap ? (capped ? [S.warn, ' · cap reached'] : [S.faint, '']) : [S.faint, ' · no daily cap']);
  if (segWidth(segs) <= w) return fit(segs, w);
  // Compact: "22:00-07:00 ○ · 3/10".
  const short: Seg[] = [['', ' '], ...(hours ? [[S.text, hours + ' '] as Seg, l.inside === false ? [S.warn, '○ off'] as Seg : [S.good, '● on'] as Seg] : [[S.text, 'any time'] as Seg]),
    [S.faint, ' · '], [capped ? S.warn : S.text, cap ? `${today}/${cap} today` : `${today} today`]];
  return fit(short, w);
}

type Context = 'agent' | 'project' | 'job' | 'none';
type Key = { k: string; long: string; short: string; scope: 'all' | Exclude<Context, 'none'>; drop: number };
const KEYS: Key[] = [
  { k: '↑↓', long: 'navigate', short: 'move', scope: 'all', drop: 7 },
  { k: 'A', long: 'add/authorize', short: 'add', scope: 'all', drop: 6 },
  { k: '+/-', long: 'limit', short: 'limit', scope: 'agent', drop: 5 },
  { k: 'P', long: 'pause/resume', short: 'pause', scope: 'agent', drop: 4 },
  { k: 'R', long: 'revoke', short: 'revoke', scope: 'agent', drop: 3 },
  { k: 'S', long: 'stop job', short: 'stop', scope: 'job', drop: 2 },
  { k: 'O', long: 'opt in/out', short: 'opt', scope: 'project', drop: 6.5 },
  { k: 'J', long: 'projects', short: 'proj', scope: 'all', drop: 6.4 },
  { k: 'B', long: 'pair', short: 'pair', scope: 'all', drop: 1 },
  { k: '?', long: 'help', short: 'help', scope: 'all', drop: 8 },
  { k: 'Q', long: 'quit', short: 'quit', scope: 'all', drop: Infinity },
];

const ALWAYS = new Set(['↑↓', 'Q', '?']);

// Every key with what it does, for the help overlay.
const HELP: [string, string][] = [
  ['↑ ↓', 'move between agents, public task roles and jobs'],
  ['A', 'add the selected agent; signs it in first if needed'],
  ['+ -', 'raise or lower the selected agent\'s local task limit'],
  ['P', 'pause or resume the selected agent; running reviews are handed off'],
  ['R', 'revoke the selected agent (press twice); running tasks drain'],
  ['O', 'opt in or out of the selected public task role'],
  ['J', 'choose projects: owner/name adds, -owner/name removes, all = every project'],
  ['S', 'stop the selected running job (press twice)'],
  ['B', 'pair this computer with your GitHub account'],
  ['?', 'show or hide this help · Esc also closes it'],
  ['Q', 'quit · running reviews are handed off first'],
];
const HELP_NOTE = 'Limits are set from a shell: kinetic limits hours 22:00-07:00 · kinetic limits daily 20 · kinetic limits shows them. The PROJECTS row lists who you give to; the header shows your active hours and today\'s count.';

/** Splits text into lines of at most `w` columns at spaces; a longer word is cut by fit(). */
function wrap(text: string, w: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && displayWidth(line + ' ' + word) > w) { out.push(line); line = word; }
    else line = line ? line + ' ' + word : word;
  }
  if (line) out.push(line);
  return out;
}

function helpLines(cw: number): BodyLine[] {
  const keyW = 4;
  const lines: BodyLine[] = [{ segs: fit([[S.key, 'HELP'], [S.faint, ' · every key']], cw) }];
  for (const [k, d] of HELP)
    wrap(d, Math.max(8, cw - keyW)).forEach((part, i) => lines.push({ segs: fit([[S.key, (i ? '' : k).padEnd(keyW)], [S.text, part]], cw) }));
  lines.push({ segs: [] });
  for (const part of wrap(HELP_NOTE, Math.max(8, cw))) lines.push({ segs: fit([[S.muted, part]], cw) });
  return lines;
}

type Extras = { projects: boolean; scope: boolean; help: boolean };
function shortcuts(context: Context, w: number, enabled: ReadonlySet<string> | undefined, extras: Extras): Seg[] {
  const all = KEYS.filter(k => (k.scope !== 'project' || extras.projects) && (k.k !== 'J' || extras.scope) && (k.k !== '?' || extras.help));
  // 'lit' labels only the keys that act on the selection; dimmed keys show just their letter.
  const build = (keys: Key[], mode: 'long' | 'short' | 'lit' | 'keys', gap: string): Seg[] =>
    keys.flatMap((key, i) => {
      const on = ALWAYS.has(key.k) || (enabled ? enabled.has(key.k) : key.scope === 'all' || key.scope === context);
      const segs: Seg[] = i ? [['', gap]] : [];
      segs.push([on ? S.key : S.faint, key.k]);
      if (mode === 'long' || mode === 'short') segs.push([on ? S.muted : S.faint, ' ' + key[mode]]);
      else if (mode === 'lit' && on) segs.push([S.muted, ' ' + key.short]);
      return segs;
    });
  const inner = w - 2;
  for (const [mode, gap] of [['long', '   '], ['long', '  '], ['short', '  '], ['short', ' '], ['lit', '  '], ['lit', ' '], ['keys', ' ']] as const) {
    const segs = build(all, mode, gap);
    if (segWidth(segs) <= inner) return fit([['', ' '], ...segs], w);
  }
  const keys = [...all];
  const order = [...all].sort((a, b) => a.drop - b.drop);
  for (const victim of order) {
    const segs = build(keys, 'keys', ' ');
    if (segWidth(segs) <= inner) return fit([['', ' '], ...segs], w);
    if (victim.drop === Infinity) break;
    keys.splice(keys.indexOf(victim), 1);
  }
  return fit([[S.key, 'Q'], [S.muted, ' quit']], w);
}

/** The pairing code, whole: labelled when it fits, otherwise wrapped across as many rows as needed. */
function codeLines(code: string, w: number): Seg[][] {
  for (const label of [' Pairing code ', ' Code ', ''])
    if (displayWidth(label) + displayWidth(code) <= w) return [[[S.muted, label], [S.badge, code]]];
  const rows: Seg[][] = [];
  let acc = '';
  for (const ch of code) {
    if (acc && displayWidth(acc + ch) > w) { rows.push([[S.badge, acc]]); acc = ''; }
    acc += ch;
  }
  if (acc) rows.push([[S.badge, acc]]);
  return rows;
}

function rule(w: number, note: string): Seg[] {
  if (!note || w < displayWidth(note) + 6) return [[S.rule, '─'.repeat(Math.max(0, w))]];
  const tail = 2;
  return [[S.rule, '─'.repeat(w - displayWidth(note) - 2 - tail)], [S.muted, ` ${note} `], [S.rule, '─'.repeat(tail)]];
}

// ---------- entry point ----------

/** A footer with a fixed set of key hints, for modes that take over the keyboard. */
function modeFooter(hints: [string, string][], w: number): Seg[] {
  const segs: Seg[] = [['', ' ']];
  hints.forEach(([k, d], i) => { if (i) segs.push(['', '   ']); segs.push([S.key, k], [S.muted, ' ' + d]); });
  return fit(segs, w);
}

// Two columns (main list beside activity) from this width up.
const WIDE_AT = 110;

export function render(view: View, width: number, height: number): string {
  const w = Math.min(MAX_COLS, Math.floor(Number(width)));
  const h = Math.min(MAX_ROWS, Math.floor(Number(height)));
  if (!(w > 0) || !(h > 0)) return '';

  const agents = Array.isArray(view?.agents) ? view.agents.filter(a => a && typeof a === 'object') : [];
  const jobs = Array.isArray(view?.jobs) ? view.jobs.filter(j => j && typeof j === 'object') : [];
  const projects = Array.isArray(view?.projects) ? view.projects.filter(p => p && typeof p === 'object') : undefined;
  const scope = view?.scope && typeof view.scope === 'object' ? view.scope : undefined;
  const limits = view?.limits && typeof view.limits === 'object' ? view.limits : undefined;
  const contribution = view?.contribution && typeof view.contribution === 'object' ? view.contribution : undefined;
  const activity = Array.isArray(view?.activity) ? view.activity.filter(e => e && typeof e === 'object') : undefined;
  const prompt = view?.prompt && typeof view.prompt === 'object' ? view.prompt : undefined;
  const helpOpen = view?.help === true;
  const pn = projects?.length ?? 0;
  const total = agents.length + pn + jobs.length;
  const raw = Number(view?.selected);
  const sel = total && !helpOpen && Number.isFinite(raw) ? Math.min(total - 1, Math.max(0, Math.trunc(raw))) : -1;
  const context: Context = sel < 0 ? 'none' : sel < agents.length ? 'agent' : sel < agents.length + pn ? 'project' : 'job';
  const message = clean(view?.message);
  const enabled = Array.isArray(view?.enabled) ? new Set(view.enabled.filter(k => typeof k === 'string')) : undefined;

  // Vertical budget: pairing code, header and shortcuts first, then the prompt or message,
  // then the limits status line, then separators. The body takes the rest.
  const code = clean(view?.code).replace(/ /g, '');
  const codeRows = code ? codeLines(code, w).slice(0, h) : [];
  let rem = h - codeRows.length;
  const hasHeader = rem >= 1;
  const hasFooter = rem >= 2;
  rem = Math.max(0, rem - (hasHeader ? 1 : 0) - (hasFooter ? 1 : 0));
  const hasMessage = prompt ? rem >= 1 : message ? rem >= 2 : rem >= 6;
  if (hasMessage) rem--;
  const hasStatus = limits !== undefined && rem >= 6;
  if (hasStatus) rem--;
  let hasRules = rem >= 5;
  let bodyH = Math.max(0, rem - (hasRules ? 2 : 0));

  // Body: one-column gutter for the selection marker, one column right margin. From WIDE_AT
  // columns, contribution and activity move to a right-hand panel beside the main list.
  const gutter = w >= 6 ? 2 : 0;
  const extras = contribution !== undefined || activity !== undefined;
  const wide = extras && !helpOpen && w >= WIDE_AT && bodyH >= 6;
  const rw = wide ? Math.min(64, Math.max(36, Math.floor(w * 0.38))) : 0;
  const lw = wide ? w - rw - 3 : w; // left width; " │ " separates the panels
  const cw = Math.max(0, lw - gutter - (lw >= 6 ? 1 : 0));

  const body: BodyLine[] = helpOpen ? helpLines(cw) : [
    ...agentLines(agents, cw), { segs: [] },
    ...(projects ? [...projectLines(projects, cw, agents.length), { segs: [] }] : []),
    ...(scope ? [...scopeLines(scope, cw), { segs: [] }] : []),
    ...jobLines(jobs, cw, agents.length + pn),
  ];
  // The rules only carry scroll hints. When the list fits without them and the extra panels
  // would be squeezed below it, give their two lines to the body instead.
  if (!wide && extras && !helpOpen && hasRules && body.length <= bodyH) { hasRules = false; bodyH += 2; }
  // Lower-priority panels. Beside the list when wide; otherwise below it, only in room the
  // essentials leave free, contribution before activity, and activity trimmed to fit.
  const side: BodyLine[] = [];
  if (!helpOpen) {
    const panelW = wide ? rw - 1 : cw;
    const room = () => wide ? bodyH - side.length : bodyH - body.length - side.length;
    if (contribution && room() >= (wide ? 1 : 2)) {
      const c = contributionLines(contribution, panelW);
      if (room() >= c.length + (wide ? 0 : 1)) side.push(...(wide ? [] : [{ segs: [] }]), ...c);
    }
    if (activity) {
      const gap = side.length ? 1 : wide ? 0 : 1;
      const n = room() - gap - 1;
      if (n >= 1 || (n >= 0 && !activity.length)) side.push(...(gap ? [{ segs: [] }] : []), ...activityLines(activity, panelW, Math.min(n, activity.length)));
    }
    if (!wide) body.push(...side);
  }
  const selLine = body.findIndex(l => l.item === sel);
  let start = 0;
  if (body.length > bodyH && bodyH > 0) {
    const want = selLine < 0 ? 0 : selLine - bodyH + Math.min(2, bodyH);
    start = Math.max(0, Math.min(body.length - bodyH, want, selLine < 0 ? Infinity : selLine));
  }
  const shown = body.slice(start, start + bodyH);
  const above = start;
  const below = Math.max(0, body.length - start - bodyH);

  const out: string[] = [];
  const blocked = hasStatus ? '' : blockedBy(limits);
  if (hasHeader) out.push(emit(fit(header(clean(view?.node), clean(view?.connection), w, clean(view?.login), clean(view?.connectionKind), blocked), w), S.bar));
  for (const row of codeRows) out.push(emit(fit(row, w)));
  if (hasStatus) out.push(emit(limitsLine(limits!, w), S.bar));
  if (hasRules) out.push(emit(fit(rule(w, above ? `↑ ${above} more` : ''), w)));
  for (let i = 0; i < bodyH; i++) {
    const line = shown[i];
    const selected = line !== undefined && line.item !== undefined && line.item === sel;
    const lead: Seg[] = gutter ? [selected ? [S.accent, '▌ '] : ['', '  ']] : [];
    const segs = line ? [...lead, ...line.segs.map(([st, t]): Seg => [selected && st === S.text ? S.strong : st, t])] : [];
    let row = emit(fit(segs, lw), selected ? S.sel : '');
    if (wide) row += emit([[S.rule, ' │ '], ...fit(side[i]?.segs ?? [], rw)]);
    out.push(row);
  }
  if (hasRules) out.push(emit(fit(rule(w, below ? `↓ ${below} more` : ''), w)));
  if (hasMessage) {
    if (prompt) {
      const segs: Seg[] = [['', ' '], [S.key, clean(prompt.label) + ' › '], [S.strong, clean(prompt.value)], [S.accent, '▏']];
      const hint = clean(prompt.hint);
      // The typed text stays visible: the hint goes first when space runs out.
      out.push(emit(fit(hint && segWidth(segs) + displayWidth(hint) + 2 <= w ? [...segs, ['', '  '], [S.faint, hint]] : segs, w)));
    } else out.push(emit(fit(message ? [['', ' '], [S.accent, '› '], [S.text, message]] : [], w)));
  }
  if (hasFooter) {
    const footer = helpOpen ? modeFooter([['?', 'close'], ['Esc', 'close'], ['Q', 'quit']], w)
      : prompt ? modeFooter([['Enter', 'save'], ['Esc', 'cancel']], w)
      : shortcuts(context, w, enabled, { projects: projects !== undefined, scope: scope !== undefined, help: view?.help !== undefined });
    out.push(emit(footer, S.bar));
  }
  return out.join('\n');
}
