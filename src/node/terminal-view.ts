// Pure ANSI renderer for the live node manager. No I/O.
// render() returns exactly `height` lines (joined by "\n", no trailing newline),
// each exactly `width` display columns, so a caller can redraw with "\x1b[H" + frame.
// Colours are the theme's (theme.ts), at the depth the caller passes.

// usage: what the agent used, shown after its name ("today 12k in · 1k out · $0.40").
// label: its product name, drawn in its own colour. on: whether the contributor turned it on.
// auth: its sign-in as the dashboard last checked it ('ready', 'signed-out', 'missing', ...).
// model: the model chosen for it ('default': the CLI decides).
export type Agent = { name: string; state: string; limit: number; held: number; usage?: string; label?: string; on?: boolean; auth?: string; busy?: string; model?: string };
// repo, number, role and elapsed (seconds) are optional: when any job carries a role or an
// elapsed time, the jobs table gains ROLE and TIME columns, and repo#number replaces the title.
export type Job = {
  id: string; agent: string; title: string; state: string;
  repo?: string; number?: number; role?: string; elapsed?: number;
  // What the agent is doing, after the target: "42 events · Edit · 12k in · 1k out".
  detail?: string;
  // A subtask of the job above it: drawn indented under its parent.
  child?: boolean;
  // The model it runs on, first on the detail line.
  model?: string;
};
// Contributor limits as the header shows them. hours is "HH:MM-HH:MM" or null for any time.
export type LimitsView = { hours: string | null; inside: boolean; today: number; cap: number | null };
// The projects this node gives to: every registered project, or a chosen list.
export type ScopeView = { mode: 'all' } | { mode: 'list'; repos: string[] };
export type ActivityView = { time: string; kind: string; text: string };
export type ContributionView = { today: number; week: number; total: number; usage?: { today: string; total: string } };
// An inline text prompt shown in place of the message line, with an optional hint.
export type PromptView = { label: string; value: string; hint?: string };
export type View = {
  node: string;
  connection: string;
  agents: Agent[];
  jobs: Job[];
  selected: number; // index into agents, then jobs
  message: string;
  // Optional: shortcut labels (as shown in the legend, e.g. 'A', '+/-') that act on the
  // current selection. When given, every other action key is dimmed. ↑↓ and Q are always on.
  enabled?: string[];
  // Optional: a pairing code. It is shown on its own line(s) directly under the header and is
  // never truncated: at narrow widths it wraps, and it outranks everything else on screen.
  code?: string;
  // Optional richer state. Each is shown only when given, so older callers render as before.
  login?: string; // the paired GitHub account, shown as @login
  // The connection category (online, connecting, not-paired, offline, denied, error) picks its colour.
  connectionKind?: string;
  limits?: LimitsView;
  scope?: ScopeView; // adds the PROJECTS section and the J key
  activity?: ActivityView[]; // oldest first; the most recent that fit are shown
  contribution?: ContributionView;
  help?: boolean; // when defined, the ? key is listed; when true, the help overlay replaces the body
  prompt?: PromptView;
  // The project picker, drawn in place of the body while it is open.
  picker?: Picker;
  // Choosing an agent's model, likewise.
  models?: ModelPicker;
  // How the message reads: a confirmation, an error or plain information.
  tone?: 'ok' | 'bad' | 'info';
  hub?: string; // the hub's host, in the large header
  status?: string; // what the node does now: "Taking work · up to 2 at once", "Paused"
  version?: string;
  network?: string; // the container's network (default, or host: this computer's), in the large header
  // A newer Kinetic, or an update in progress: one amber line right under the header. With it the U key shows.
  update?: string;
};
export type RenderOptions = { level?: ColorLevel; tick?: number };

import { clean, displayWidth, emit, fit, segWidth, wrap, markLines, type Seg } from './screen';
import { styles, wide, type ColorLevel, type Styles } from './theme';
import { pickerLines, type Picker } from './picker';
import { modelLines, type ModelPicker } from './model-picker';
export { clean, displayWidth };

// The roles of the theme (theme.ts); set from the colour level at the start of every render.
let S: Styles = styles('truecolor');

const MAX_COLS = 4096;
const MAX_ROWS = 2048;

// ---------- domain helpers ----------

type Tone = { style: string; glyph: string };

function tone(state: string): Tone {
  const s = state.toLowerCase();
  if (/unsupport|unauth|deauth|revok|fail|error|stop|disconn|offline|refus|cancel|reject|expir|denied|lost|dead|crash/.test(s))
    return { style: S.bad, glyph: '✕' };
  if (/pause|pend|queue|wait|connecting|busy|unconfirm|retry|hold|stale|degrad|draining|quota|outside|cap reached|handing/.test(s))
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

const AUTH: Record<string, [string, string]> = {
  ready: ['✓', 'signed in'], 'signed-out': ['○', 'not signed in'], missing: ['○', 'not installed'], unknown: ['?', 'sign-in unknown'], checking: ['·', 'checking'],
};
function agentLines(agents: Agent[], cw: number, tick = 0): BodyLine[] {
  const rows = agents.map(a => {
    const held = count(a.held), limit = count(a.limit);
    return { name: clean(a.name) || '(unnamed)', label: clean(a.label), usage: clean(a.usage), state: clean(a.state), held, limit, slots: `${held}/${limit}`,
      on: a.on, auth: clean(a.auth), busy: clean(a.busy), model: clean(a.model) };
  });
  // Rows that say whether they are on and signed in: the dashboard can change them.
  const rich = rows.some(r => r.on !== undefined);
  const stateW = longest(rows.map(r => r.state), 5, rich ? 20 : 12) + 2;
  const numW = longest(rows.map(r => r.slots), 5, 11);
  const L = layout(cw, [
    { fixed: [stateW, 9 + numW], min: rich ? 30 : 12, data: { label: true, bar: true, slots: true } },
    { fixed: [stateW, numW], min: 10, data: { label: true, bar: false, slots: true } },
    { fixed: [1, numW], min: 4, data: { label: false, bar: false, slots: true } },
    { fixed: [1], min: 0, data: { label: false, bar: false, slots: false } },
  ]);
  const { label, bar, slots } = L.data;
  const cols: Col[] = [{ w: L.flex }, { w: L.fixed[0]! }];
  const head: Seg[][] = [[[S.key, 'AGENTS'], [S.faint, ` ${rich ? rows.filter(r => r.on).length + ' on' : rows.length}`]], [[S.faint, label ? 'STATE' : '']]];
  if (slots) {
    cols.push({ w: L.fixed[1]!, align: 'right' });
    head.push([[S.faint, rich ? 'TASKS' : 'SLOTS']]);
  }
  const lines: BodyLine[] = [{ segs: columns(head, cols) }];
  if (!rows.length) lines.push({ segs: [[S.faint, 'No agents yet · press A to authorize one']] });
  const spin = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[tick % 10]!;
  const nameW = 13;
  const authOf = (r: typeof rows[number]) => r.busy ? [spin, r.busy + '…'] : AUTH[r.auth] ?? ['?', r.auth || 'sign-in unknown'];
  // The model chosen for each agent gets a column of its own; when the row is tight the sign-in
  // shrinks to its glyph first, and only then the model column goes.
  const modelW = rich && rows.some(r => r.model) ? longest(rows.map(r => r.model), 7, 18) + 2 : 0;
  const need = (m: number, wordy: boolean) => Math.max(0, ...rows.map(r => 2 + nameW + m + 2 + (wordy ? displayWidth(authOf(r)[1]!) : 0) + (r.usage ? 3 + displayWidth(r.usage) : 0)));
  const shape = !modelW || need(modelW, true) <= L.flex ? { model: modelW, wordy: true } : need(modelW, false) <= L.flex ? { model: modelW, wordy: false } : { model: 0, wordy: true };
  rows.forEach((r, i) => {
    let first: Seg[];
    if (rich) {
      const [g, t] = authOf(r);
      const authStyle = r.busy ? S.accent : r.auth === 'ready' ? S.good : S.faint;
      const model: Seg[] = shape.model ? [...fit([[r.model === 'default' || !r.model ? S.faint : S.text, r.model || 'default']], shape.model - 2), ['', '  ']] : [];
      first = [[r.on ? S.accent : S.faint, r.on ? '■ ' : '□ '], [r.on ? S.agent(r.name) : S.muted, (r.label || r.name).padEnd(nameW)], ...model,
        [authStyle, g + (shape.wordy ? ' ' : '')], ...(shape.wordy ? [[r.auth === 'ready' && !r.busy ? S.text : S.muted, t] as Seg] : []), ...(r.usage ? [[S.faint, `${shape.wordy ? ' ·' : ''} ${r.usage}`] as Seg] : [])];
    } else first = [[S.text, r.name], ...(r.usage ? [[S.faint, ` · ${r.usage}`] as Seg] : [])];
    const cells: Seg[][] = [first, rich && !r.on ? [[S.faint, label ? '○ Off' : '○']] : status(r.state, label)];
    const num: Seg = [r.held > r.limit ? S.warn : S.muted, r.slots];
    if (slots) cells.push(rich && !r.on ? [] : bar ? [...meter(r.held, r.limit, 8), ...fit([num], numW + 1, 'right')] : [num]);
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
  return `${repo}${n}`;
}

function jobLines(jobs: Job[], cw: number, offset: number): BodyLine[] {
  // Rich jobs carry a role or an elapsed time; they get ROLE and TIME columns.
  const rich = jobs.some(j => j.role !== undefined || j.elapsed !== undefined || j.repo !== undefined);
  const rows = jobs.map(j => ({
    id: clean(j.id) || '—', agent: clean(j.agent), title: jobTarget(j), state: clean(j.state),
    role: clean(j.role), time: j.elapsed === undefined ? '' : elapsed(j.elapsed), detail: clean(j.detail), child: j.child === true, model: clean(j.model),
  }));
  const title: Seg[] = [[S.key, 'JOBS'], [S.faint, ` ${rows.length}`]];
  const idW = Math.max(longest(rows.map(r => r.id), 4, 10), segWidth(title));
  const agentW = longest(rows.map(r => r.agent), 5, 14);
  const stateW = longest(rows.map(r => r.state), 5, 20) + 2;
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
    cells.push([...(r.child ? [[S.faint, '↳ '] as Seg] : []), [S.text, r.title || '(untitled)']]);
    if (role) cells.push([[S.muted, r.role]]);
    if (time) cells.push([[S.muted, r.time]]);
    if (agent) cells.push([[S.muted, r.agent]]);
    cells.push(status(r.state, label));
    lines.push({ segs: columns(cells, cols), item: offset + i });
    // What the agent is doing goes on a line of its own, under the task.
    if (r.detail || r.model) lines.push({ segs: fit([['', r.child ? '    ' : '  '], ...(r.model ? [[S.text, r.model] as Seg, ...(r.detail ? [[S.faint, ' · '] as Seg] : [])] : []), [S.muted, r.detail]], cw) });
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
  connection: { style: S.muted, glyph: '◆' },
  resumed: { style: S.info, glyph: '↻' },
  'handed-off': { style: S.warn, glyph: '⇢' },
  room: { style: S.accent, glyph: '#' },
  cancelled: { style: S.muted, glyph: '⊘' },
  settings: { style: S.muted, glyph: '◇' },
  update: { style: S.warn, glyph: '↑' },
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
  const usage: BodyLine[] = c.usage && typeof c.usage === 'object'
    ? [{ segs: fit([[S.muted, 'Today '], [S.text, clean(c.usage.today)]], cw) }, { segs: fit([[S.muted, 'All time '], [S.text, clean(c.usage.total)]], cw) }] : [];
  if (segWidth(full) <= cw) return [{ segs: fit(full, cw) }, ...usage];
  return [
    { segs: fit([[S.key, 'YOUR CONTRIBUTION']], cw) },
    { segs: fit([...n('today', c.today), sep, ...n('7d', c.week), sep, ...n('all', c.total)], cw) },
    ...usage,
  ];
}


// ---------- chrome ----------

// One colour per connection category, so a glance tells waiting from broken.
const CONNECTION: Record<string, () => Tone> = {
  online: () => ({ style: S.good, glyph: '●' }),
  connecting: () => ({ style: S.warn, glyph: '◌' }),
  'not-paired': () => ({ style: S.muted, glyph: '○' }),
  offline: () => ({ style: S.bad, glyph: '✕' }),
  denied: () => ({ style: S.bad, glyph: '✕' }),
  error: () => ({ style: S.bad, glyph: '✕' }),
};

function connectionSegs(connection: string, kind: string, labelled: boolean): Seg[] {
  const t = Object.hasOwn(CONNECTION, kind) ? CONNECTION[kind]!() : undefined;
  if (!t) return status(connection || 'unknown', labelled);
  return labelled ? [[t.style, t.glyph + ' '], [t.style, connection || kind]] : [[t.style, t.glyph]];
}

function header(node: string, connection: string, w: number, login = '', kind = '', blocked = ''): Seg[] {
  const full = connectionSegs(connection, kind, true);
  const conn = fit(full, Math.min(segWidth(full), Math.max(8, Math.floor(w / 3))));
  const connW = segWidth(conn);
  const badge: Seg = [S.title, 'KINETIC'];
  const who: Seg[] = login ? [[S.faint, ' · '], [S.accent, '@' + login]] : [];
  const name: Seg[] = node ? [[S.faint, 'node '], [S.strong, node], ...who] : [[S.faint, 'no node'], ...who];
  // When limits stop new work and there is no status line, the header still says so.
  const flag: Seg[] = blocked ? [[S.warn, blocked], ['', '  ']] : [];
  const flagW = segWidth(flag);
  const lead: Seg[] = [['', ' '], [S.accent, '◢ '], badge, ['', '  ']];
  if (w >= 11 + 8 + 2 + connW + flagW + 1) return [...fit([...lead, ...name], w - connW - flagW - 1), ...flag, ...conn, ['', ' ']];
  if (w >= 11 + 8 + 2 + connW + 1) return [...fit([...lead, ...name], w - connW - 1), ...conn, ['', ' ']];
  if (w >= 2 + 4 + 1 + connW) return [...fit([[S.accent, '◢ '], [S.strong, node || '—']], w - connW - 1), ['', ' '], ...conn];
  return fit([[S.accent, '◢ '], ...connectionSegs(connection, kind, false), ['', ' '], [S.strong, node || '—']], w);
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
function limitsLine(l: LimitsView, w: number, lead = ' '): Seg[] {
  const hours = clean(l.hours);
  const cap = count(l.cap), today = count(l.today);
  const capped = cap > 0 && today >= cap;
  const segs: Seg[] = [['', lead], [S.muted, 'Active hours ']];
  if (!hours) segs.push([S.text, 'any time']);
  else segs.push([S.text, hours], [S.faint, ' · '], l.inside === false ? [S.warn, '○ outside · no new work'] : [S.good, '● inside']);
  segs.push([S.faint, '   '], [S.muted, 'Today '], [capped ? S.warn : S.text, cap ? `${today}/${cap} tasks` : `${today} tasks`]);
  segs.push(cap ? (capped ? [S.warn, ' · cap reached'] : [S.faint, '']) : [S.faint, ' · no daily cap']);
  if (segWidth(segs) <= w) return fit(segs, w);
  // Compact: "22:00-07:00 ○ · 3/10".
  const short: Seg[] = [['', lead], ...(hours ? [[S.text, hours + ' '] as Seg, l.inside === false ? [S.warn, '○ off'] as Seg : [S.good, '● on'] as Seg] : [[S.text, 'any time'] as Seg]),
    [S.faint, ' · '], [capped ? S.warn : S.text, cap ? `${today}/${cap} today` : `${today} today`]];
  return fit(short, w);
}

/**
 * The large header: the mark beside four lines (name and connection, the hub, the limits, what the
 * node does now), then a hairline.
 */
function bigHeader(view: View, w: number, limits: LimitsView | undefined, note: string): string[] {
  const logo = markLines(4, S);
  const lw = segWidth(logo[0]!);
  const rw = w - lw - 4;
  const node = clean(view?.node), login = clean(view?.login);
  const conn = connectionSegs(clean(view?.connection), clean(view?.connectionKind), true);
  const title: Seg[] = [[S.title, wide('Kinetic')], ['', '   '], ...(node ? [[S.faint, 'node '] as Seg, [S.strong, node] as Seg] : [[S.faint, 'no node'] as Seg]),
    ...(login ? [[S.faint, ' · '] as Seg, [S.accent, '@' + login] as Seg] : [])];
  const cw = segWidth(conn);
  const top: Seg[] = segWidth(title) + cw + 2 <= rw ? [...fit(title, rw - cw - 1), ...conn, ['', ' ']] : fit([...title.slice(0, 1), ['', '  '], ...conn], rw);
  const hub = clean(view?.hub), version = clean(view?.version);
  const net = clean(view?.network);
  const second: Seg[] = [[S.muted, hub ? `hub ${hub}` : ''], ...(version ? [[S.faint, `   Kinetic ${version}`] as Seg] : []),
    ...(net ? [[S.faint, '   network '] as Seg, [/^host/.test(net) ? S.warn : S.faint, net] as Seg] : [])];
  const third: Seg[] = limits ? limitsLine(limits, rw, '') : [];
  const st = clean(view?.status);
  const fourth: Seg[] = st ? [[/^(paused|not|no |every)/i.test(st) ? S.warn : S.good, /^(paused|not|no |every)/i.test(st) ? '○ ' : '● '], [S.text, st]] : [];
  const right = [top, second, third, fourth];
  const out = logo.map((l, i) => emit([['', ' '], ...l, ['', '   '], ...fit(right[i]!, rw)]));
  out.push(emit(fit(rule(w, note), w)));
  return out;
}

type Context = 'agent' | 'job' | 'none';
type Key = { k: string; long: string; short: string; scope: 'all' | Exclude<Context, 'none'>; drop: number };
const KEYS: Key[] = [
  { k: '↑↓', long: 'navigate', short: 'move', scope: 'all', drop: 7 },
  { k: 'Space', long: 'agent on/off', short: 'on/off', scope: 'agent', drop: 5.5 },
  { k: 'S', long: 'sign in', short: 'sign in', scope: 'agent', drop: 5.2 },
  { k: 'M', long: 'model', short: 'model', scope: 'agent', drop: 5.1 },
  { k: '+/-', long: 'agents at once', short: 'agents', scope: 'all', drop: 5 },
  { k: '</>', long: 'node at once', short: 'node', scope: 'agent', drop: 3 },
  { k: 'P', long: 'pause/resume', short: 'pause', scope: 'all', drop: 4 },
  { k: 'J', long: 'projects', short: 'proj', scope: 'all', drop: 6.4 },
  { k: 'H', long: 'hours', short: 'hours', scope: 'all', drop: 6.2 },
  { k: 'D', long: 'daily cap', short: 'cap', scope: 'all', drop: 6.1 },
  { k: 'U', long: 'update', short: 'update', scope: 'all', drop: 6.5 },
  { k: '?', long: 'help', short: 'help', scope: 'all', drop: 8 },
  { k: 'Q', long: 'quit', short: 'quit', scope: 'all', drop: Infinity },
];

const ALWAYS = new Set(['↑↓', 'Q', '?']);

// Every key with what it does, for the help overlay.
const HELP: [string, string][] = [
  ['↑ ↓', 'move between your agents and the tasks they run'],
  ['Space', 'turn the selected agent on or off; turning on installs it and signs it in when needed'],
  ['S', 'sign the selected agent in (again): its own sign-in runs here, then the dashboard comes back'],
  ['M', 'choose the selected agent\'s model and effort: Default (the CLI decides), one its CLI lists, or any name it accepts; ←→ its effort, when its CLI has one; from its next task, running tasks keep theirs'],
  ['+ -', 'more or fewer at once: the selected agent\'s own limit, or on a task the node\'s'],
  ['< >', 'more or fewer agents at once on the node; work beyond a limit is handed back'],
  ['P', 'pause or resume; running tasks are handed back with their journal and changes'],
  ['J', 'choose projects: every project on the hub, or the ones you tick'],
  ['H', 'active hours, like 22:00-07:00 (empty: any time)'],
  ['D', 'daily cap: tasks started a day (empty: no cap)'],
  ['R', 'tell the node to read its settings again'],
  ['U', 'update Kinetic now, when a newer release is out: running tasks finish first, then this computer installs it and starts the node again'],
  ['?', 'show or hide this help · Esc also closes it'],
  ['Q', 'quit the dashboard'],
];
const HELP_NOTE = 'Every change reaches the running node at once. Roles and tasks come from the hub; a task another agent started continues from its journal and changes. The same settings work from a shell: kinetic limits hours 22:00-07:00 · kinetic limits daily 20 · kinetic agents enable codex.';

function helpLines(cw: number, readOnly: boolean): BodyLine[] {
  const keyW = 7;
  const lines: BodyLine[] = [{ segs: fit([[S.key, 'HELP'], [S.faint, readOnly ? ' · read-only: only ↑↓, ? and Q work' : ' · every key']], cw) }, { segs: [] }];
  for (const [k, d] of HELP)
    wrap(d, Math.max(8, cw - keyW)).forEach((part, i) => lines.push({ segs: fit([[S.key, (i ? '' : k).padEnd(keyW)], [S.text, part]], cw) }));
  lines.push({ segs: [] });
  for (const part of wrap(HELP_NOTE, Math.max(8, cw))) lines.push({ segs: fit([[S.muted, part]], cw) });
  return lines;
}

type Extras = { scope: boolean; help: boolean; rich: boolean; update?: boolean };
function shortcuts(context: Context, w: number, enabled: ReadonlySet<string> | undefined, extras: Extras): Seg[] {
  const all = KEYS.filter(k => (k.k !== 'U' || extras.update) && (k.k !== 'J' || extras.scope) && (k.k !== '?' || extras.help) && (extras.rich || !['Space', 'S', 'M', 'H', 'D'].includes(k.k)));
  // 'lit' labels only the keys that act on the selection; dimmed keys show just their letter.
  const build = (keys: Key[], mode: 'long' | 'short' | 'lit' | 'keys', gap: string): Seg[] =>
    keys.flatMap((key, i) => {
      const on = ALWAYS.has(key.k) || (enabled ? enabled.has(key.k) && (key.scope === 'all' || key.scope === context) : key.scope === 'all' || key.scope === context);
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
const WIDE_AT = 140;

export function render(view: View, width: number, height: number, opts: RenderOptions = {}): string {
  S = styles(opts.level ?? 'truecolor');
  const w = Math.min(MAX_COLS, Math.floor(Number(width)));
  const h = Math.min(MAX_ROWS, Math.floor(Number(height)));
  if (!(w > 0) || !(h > 0)) return '';

  const agents = Array.isArray(view?.agents) ? view.agents.filter(a => a && typeof a === 'object') : [];
  const jobs = Array.isArray(view?.jobs) ? view.jobs.filter(j => j && typeof j === 'object') : [];
  const scope = view?.scope && typeof view.scope === 'object' ? view.scope : undefined;
  const limits = view?.limits && typeof view.limits === 'object' ? view.limits : undefined;
  const contribution = view?.contribution && typeof view.contribution === 'object' ? view.contribution : undefined;
  const activity = Array.isArray(view?.activity) ? view.activity.filter(e => e && typeof e === 'object') : undefined;
  const prompt = view?.prompt && typeof view.prompt === 'object' ? view.prompt : undefined;
  const pick = view?.picker && typeof view.picker === 'object' ? view.picker : undefined;
  const models = !pick && view?.models && typeof view.models === 'object' ? view.models : undefined;
  const modal = !!pick || !!models;
  const helpOpen = view?.help === true;
  const total = agents.length + jobs.length;
  const raw = Number(view?.selected);
  const sel = total && !helpOpen && !modal && Number.isFinite(raw) ? Math.min(total - 1, Math.max(0, Math.trunc(raw))) : -1;
  const context: Context = sel < 0 ? 'none' : sel < agents.length ? 'agent' : 'job';
  const message = clean(view?.message);
  const enabled = Array.isArray(view?.enabled) ? new Set(view.enabled.filter(k => typeof k === 'string')) : undefined;
  const rich = agents.some(a => a.on !== undefined);

  // Vertical budget: pairing code, header and shortcuts first, then the prompt or message,
  // then the limits status line, then separators. The body takes the rest. Tall and wide enough,
  // the header is the large one, with the mark.
  const code = clean(view?.code).replace(/ /g, '');
  const codeRows = code ? codeLines(code, w).slice(0, h) : [];
  const big = !code && rich && h >= 24 && w >= 72;
  let rem = h - codeRows.length;
  const hasHeader = rem >= 1;
  const hasFooter = rem >= 2;
  rem = Math.max(0, rem - (big ? 5 : hasHeader ? 1 : 0) - (hasFooter ? 1 : 0));
  const update = clean(view?.update);
  const hasUpdate = !!update && rem >= 3;
  if (hasUpdate) rem--;
  const hasMessage = prompt ? rem >= 1 : message ? rem >= 2 : rem >= 6;
  if (hasMessage) rem--;
  const hasStatus = !big && limits !== undefined && rem >= 6;
  if (hasStatus) rem--;
  let hasRules = rem >= 5;
  // The large header ends with the upper rule itself.
  let bodyH = Math.max(0, rem - (hasRules ? (big ? 1 : 2) : 0));

  // Body: one-column gutter for the selection marker, one column right margin. From WIDE_AT
  // columns, contribution and activity move to a right-hand panel beside the main list.
  const gutter = w >= 6 ? 2 : 0;
  const extras = contribution !== undefined || activity !== undefined;
  const wide = extras && !helpOpen && !modal && w >= WIDE_AT && bodyH >= 6;
  const rw = wide ? Math.min(64, Math.max(36, Math.floor(w * 0.38))) : 0;
  const lw = wide ? w - rw - 3 : w; // left width; " │ " separates the panels
  const cw = Math.max(0, lw - gutter - (lw >= 6 ? 1 : 0));

  const body: BodyLine[] = helpOpen ? helpLines(cw, enabled !== undefined && enabled.size === 0)
    : pick ? [{ segs: fit([[S.key, 'PROJECTS'], [S.faint, ' · every project on the hub, or the ones you tick']], cw) }, { segs: [] },
      ...pickerLines(pick, cw, Math.max(3, bodyH - 2), S).map(segs => ({ segs }))]
    : models ? [{ segs: fit([[S.key, 'MODEL'], [S.faint, ' · '], [S.agent(models.agent), clean(agents.find(a => a.name === models.agent)?.label) || models.agent]], cw) }, { segs: [] },
      ...modelLines(models, cw, Math.max(3, bodyH - 2), S).map(segs => ({ segs }))]
    : [
      ...agentLines(agents, cw, opts.tick ?? 0), { segs: [] },
      ...(scope ? [...scopeLines(scope, cw), { segs: [] }] : []),
      ...jobLines(jobs, cw, agents.length),
    ];
  // The rules only carry scroll hints. When the list fits without them and the extra panels
  // would be squeezed below it, give their two lines to the body instead.
  if (!wide && extras && !helpOpen && !modal && hasRules && body.length <= bodyH) { hasRules = false; bodyH += big ? 1 : 2; }
  if (modal && hasRules) { hasRules = false; bodyH += big ? 1 : 2; }
  // Lower-priority panels. Beside the list when wide; otherwise below it, only in room the
  // essentials leave free, contribution before activity, and activity trimmed to fit.
  const side: BodyLine[] = [];
  if (!helpOpen && !modal) {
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
  if (body.length > bodyH && bodyH > 0 && !modal) {
    const want = selLine < 0 ? 0 : selLine - bodyH + Math.min(2, bodyH);
    start = Math.max(0, Math.min(body.length - bodyH, want, selLine < 0 ? Infinity : selLine));
  }
  const shown = body.slice(start, start + bodyH);
  const above = start;
  const below = Math.max(0, body.length - start - bodyH);

  const out: string[] = [];
  const blocked = hasStatus || big ? '' : blockedBy(limits);
  if (big) out.push(...bigHeader(view, w, limits, above ? `↑ ${above} more` : ''));
  else if (hasHeader) out.push(emit(fit(header(clean(view?.node), clean(view?.connection), w, clean(view?.login), clean(view?.connectionKind), blocked), w), S.bar));
  // In the one accent, amber: a badge, then what to do.
  if (hasUpdate) out.push(emit(fit([['', ' '], [S.badge, ' ↑ UPDATE '], ['', ' '], [S.key, update]], w)));
  for (const row of codeRows) out.push(emit(fit(row, w)));
  if (hasStatus) out.push(emit(limitsLine(limits!, w), S.bar));
  if (hasRules && !big) out.push(emit(fit(rule(w, above ? `↑ ${above} more` : ''), w)));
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
    } else {
      const t = view?.tone;
      const mark: Seg = t === 'bad' ? [S.bad, '✕ '] : t === 'ok' ? [S.good, '✓ '] : [S.accent, '› '];
      out.push(emit(fit(message ? [['', ' '], mark, [S.text, message]] : [], w)));
    }
  }
  if (hasFooter) {
    const footer = helpOpen ? modeFooter([['?', 'close'], ['Esc', 'close'], ['Q', 'quit']], w)
      : pick ? modeFooter([['type', 'filter'], ['↑↓', 'move'], ['Space', 'tick'], ['Enter', 'save'], ['Esc', 'cancel']], w)
      : models ? modeFooter(models.typing ? [['type', 'a model name'], ['Enter', 'use it'], ['Esc', 'back']] : [['↑↓', 'move'], ['←→', 'effort'], ['Enter', 'use it'], ['Esc', 'cancel']], w)
      : prompt ? modeFooter([['Enter', 'save'], ['Esc', 'cancel']], w)
      : shortcuts(context, w, enabled, { scope: scope !== undefined, help: view?.help !== undefined, rich, update: !!update && (enabled?.has('U') ?? false) });
    out.push(emit(footer, S.bar));
  }
  return out.join('\n');
}
