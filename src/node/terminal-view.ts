// Pure ANSI renderer for the live node manager. No I/O, no dependencies.
// render() returns exactly `height` lines (joined by "\n", no trailing newline),
// each exactly `width` display columns, so a caller can redraw with "\x1b[H" + frame.

export type Agent = { name: string; state: string; limit: number; held: number };
export type Job = { id: string; agent: string; title: string; state: string };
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
  if (/run|active|online|connected|authori|ready|live|^ok$|work|granted/.test(s)) return { style: S.good, glyph: '●' };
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

function jobLines(jobs: Job[], cw: number, offset: number): BodyLine[] {
  const rows = jobs.map(j => ({ id: clean(j.id) || '—', agent: clean(j.agent), title: clean(j.title), state: clean(j.state) }));
  const title: Seg[] = [[S.key, 'JOBS'], [S.faint, ` ${rows.length}`]];
  const idW = Math.max(longest(rows.map(r => r.id), 4, 10), segWidth(title));
  const agentW = longest(rows.map(r => r.agent), 5, 14);
  const stateW = longest(rows.map(r => r.state), 5, 12) + 2;
  const L = layout(cw, [
    { fixed: [idW, agentW, stateW], min: 14, data: { id: true, agent: true, label: true } },
    { fixed: [idW, stateW], min: 12, data: { id: true, agent: false, label: true } },
    { fixed: [stateW], min: 10, data: { id: false, agent: false, label: true } },
    { fixed: [1], min: 0, data: { id: false, agent: false, label: false } },
  ]);
  const { id, agent, label } = L.data;
  const cols: Col[] = [];
  const head: Seg[][] = [];
  const add = (w: number, h: Seg[]) => { cols.push({ w }); head.push(h); };
  if (id) add(idW, title);
  add(L.flex, id ? [[S.faint, 'TITLE']] : title);
  if (agent) add(agentW, [[S.faint, 'AGENT']]);
  add(label ? stateW : 1, [[S.faint, label ? 'STATE' : '']]);
  const lines: BodyLine[] = [{ segs: columns(head, cols) }];
  if (!rows.length) lines.push({ segs: [[S.faint, 'No jobs']] });
  rows.forEach((r, i) => {
    const cells: Seg[][] = [];
    if (id) cells.push([[S.muted, r.id]]);
    cells.push([[S.text, r.title || '(untitled)']]);
    if (agent) cells.push([[S.muted, r.agent]]);
    cells.push(status(r.state, label));
    lines.push({ segs: columns(cells, cols), item: offset + i });
  });
  return lines;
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

function header(node: string, connection: string, w: number): Seg[] {
  const full = status(connection || 'unknown', true);
  const conn = fit(full, Math.min(segWidth(full), Math.max(8, Math.floor(w / 3))));
  const connW = segWidth(conn);
  const badge: Seg = [S.badge, ' KINETIC '];
  const name: Seg[] = node ? [[S.faint, 'node '], [S.strong, node]] : [[S.faint, 'no node']];
  if (w >= 9 + 2 + 8 + 2 + connW + 1) return [...fit([badge, ['', '  '], ...name], w - connW - 1), ...conn, ['', ' ']];
  if (w >= 2 + 4 + 1 + connW) return [...fit([[S.accent, '◆ '], [S.strong, node || '—']], w - connW - 1), ['', ' '], ...conn];
  return fit([[S.accent, '◆ '], ...status(connection || 'unknown', false), ['', ' '], [S.strong, node || '—']], w);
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
  { k: 'B', long: 'pair', short: 'pair', scope: 'all', drop: 1 },
  { k: 'Q', long: 'quit', short: 'quit', scope: 'all', drop: Infinity },
];

const ALWAYS = new Set(['↑↓', 'Q']);

function shortcuts(context: Context, w: number, enabled: ReadonlySet<string> | undefined, projects: boolean): Seg[] {
  const all = projects ? KEYS : KEYS.filter(k => k.scope !== 'project');
  const build = (keys: Key[], mode: 'long' | 'short' | 'keys', gap: string): Seg[] =>
    keys.flatMap((key, i) => {
      const on = ALWAYS.has(key.k) || (enabled ? enabled.has(key.k) : key.scope === 'all' || key.scope === context);
      const segs: Seg[] = i ? [['', gap]] : [];
      segs.push([on ? S.key : S.faint, key.k]);
      if (mode !== 'keys') segs.push([on ? S.muted : S.faint, ' ' + key[mode]]);
      return segs;
    });
  const inner = w - 2;
  for (const [mode, gap] of [['long', '   '], ['long', '  '], ['short', '  '], ['short', ' '], ['keys', ' ']] as const) {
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

export function render(view: View, width: number, height: number): string {
  const w = Math.min(MAX_COLS, Math.floor(Number(width)));
  const h = Math.min(MAX_ROWS, Math.floor(Number(height)));
  if (!(w > 0) || !(h > 0)) return '';

  const agents = Array.isArray(view?.agents) ? view.agents.filter(a => a && typeof a === 'object') : [];
  const jobs = Array.isArray(view?.jobs) ? view.jobs.filter(j => j && typeof j === 'object') : [];
  const projects = Array.isArray(view?.projects) ? view.projects.filter(p => p && typeof p === 'object') : undefined;
  const pn = projects?.length ?? 0;
  const total = agents.length + pn + jobs.length;
  const raw = Number(view?.selected);
  const sel = total && Number.isFinite(raw) ? Math.min(total - 1, Math.max(0, Math.trunc(raw))) : -1;
  const context: Context = sel < 0 ? 'none' : sel < agents.length ? 'agent' : sel < agents.length + pn ? 'project' : 'job';
  const message = clean(view?.message);
  const enabled = Array.isArray(view?.enabled) ? new Set(view.enabled.filter(k => typeof k === 'string')) : undefined;

  // Vertical budget: pairing code, header and shortcuts first, then message, then separators.
  const code = clean(view?.code).replace(/ /g, '');
  const codeRows = code ? codeLines(code, w).slice(0, h) : [];
  let rem = h - codeRows.length;
  const hasHeader = rem >= 1;
  const hasFooter = rem >= 2;
  rem = Math.max(0, rem - (hasHeader ? 1 : 0) - (hasFooter ? 1 : 0));
  const hasMessage = message ? rem >= 2 : rem >= 6;
  if (hasMessage) rem--;
  const hasRules = rem >= 5;
  const bodyH = Math.max(0, rem - (hasRules ? 2 : 0));

  // Body: one-column gutter for the selection marker, one column right margin.
  const gutter = w >= 6 ? 2 : 0;
  const cw = Math.max(0, w - gutter - (w >= 6 ? 1 : 0));
  const body: BodyLine[] = [
    ...agentLines(agents, cw), { segs: [] },
    ...(projects ? [...projectLines(projects, cw, agents.length), { segs: [] }] : []),
    ...jobLines(jobs, cw, agents.length + pn),
  ];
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
  if (hasHeader) out.push(emit(fit(header(clean(view?.node), clean(view?.connection), w), w), S.bar));
  for (const row of codeRows) out.push(emit(fit(row, w)));
  if (hasRules) out.push(emit(fit(rule(w, above ? `↑ ${above} more` : ''), w)));
  for (let i = 0; i < bodyH; i++) {
    const line = shown[i];
    const selected = line !== undefined && line.item !== undefined && line.item === sel;
    const lead: Seg[] = gutter ? [selected ? [S.accent, '▌ '] : ['', '  ']] : [];
    const segs = line ? [...lead, ...line.segs.map(([st, t]): Seg => [selected && st === S.text ? S.strong : st, t])] : [];
    out.push(emit(fit(segs, w), selected ? S.sel : ''));
  }
  if (hasRules) out.push(emit(fit(rule(w, below ? `↓ ${below} more` : ''), w)));
  if (hasMessage) out.push(emit(fit(message ? [['', ' '], [S.accent, '› '], [S.text, message]] : [], w)));
  if (hasFooter) out.push(emit(shortcuts(context, w, enabled, projects !== undefined), S.bar));
  return out.join('\n');
}
