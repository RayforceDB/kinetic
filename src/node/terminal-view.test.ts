import { test, expect } from 'bun:test';
import { render, type View } from './terminal-view';

const SGR = /\x1b\[[0-9;]*m/g;
const plain = (frame: string) => frame.split('\n').map(l => l.replace(SGR, ''));

// Independent width model for the characters used below.
function cols(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x300 && cp <= 0x36f) continue;
    w += (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x1f300 && cp <= 0x1faff) ? 2 : 1;
  }
  return w;
}

const view = (over: Partial<View> = {}): View => ({
  node: 'atlas-01',
  connection: 'connected',
  agents: [
    { name: 'claude', state: 'active', limit: 3, held: 2 },
    { name: 'codex', state: 'paused', limit: 1, held: 0 },
  ],
  jobs: [
    { id: '7f3a9c12', agent: 'claude', title: 'Refactor ledger compaction', state: 'running' },
    { id: 'b81e44d0', agent: 'codex', title: 'Review capacity tests', state: 'queued' },
  ],
  selected: 0,
  message: '',
  ...over,
});

const hostile = view({
  node: 'n\x1b[2J\x1b]0;pwned\x07ode',
  connection: 'connected\r\nfake',
  agents: [
    { name: '界界界界界界界界界界界界界界界界界界界界', state: 'active', limit: NaN, held: Infinity },
    { name: 'e\u0301\u0301\u0301 🚀🚀🚀\u202eevil\u202c', state: 'x'.repeat(200), limit: 1e12, held: -4 },
    { name: '\x9b31mcsi\x00\x7f', state: 'revoked', limit: 2, held: 9 },
  ],
  jobs: Array.from({ length: 30 }, (_, i) => ({
    id: `job-${i}-${'f'.repeat(i)}`, agent: 'a\tb', title: `T${i} ${'word '.repeat(i)}\n`, state: i % 2 ? 'failed' : 'running',
  })),
  selected: 17,
  message: 'saved\x1b[31m red\u2028line',
});

test('every frame fills exactly width × height with no overflow', () => {
  for (const v of [view(), hostile, view({ agents: [], jobs: [] })])
    for (let w = 1; w <= 130; w += 3)
      for (let h = 1; h <= 40; h += 3) {
        const lines = plain(render(v, w, h));
        expect(lines).toHaveLength(h);
        for (const line of lines) expect(cols(line)).toBe(w);
      }
});

test('only SGR escapes reach the terminal; untrusted controls become visible', () => {
  for (const w of [8, 40, 120]) {
    const frame = render(hostile, w, 30);
    const stripped = frame.replace(SGR, '');
    expect(stripped).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
    expect(frame.split('\n')).toHaveLength(30);
  }
  const text = plain(render(hostile, 160, 30)).join('\n');
  expect(text).toContain('n?[2J?]0;pwned?ode');
  expect(text).toContain('?31mcsi??');
  expect(text).toContain('?evil?');
  expect(text).toContain('saved?[31m red line');
  expect(text).not.toContain('NaN');
  expect(text).not.toContain('Infinity');
});

test('header, sections and full shortcut legend on a wide terminal', () => {
  const lines = plain(render(view({ message: 'Limit for claude set to 3' }), 120, 16));
  expect(lines[0]).toContain('KINETIC');
  expect(lines[0]).toContain('atlas-01');
  expect(lines[0]).toMatch(/● connected\s*$/);
  const text = lines.join('\n');
  for (const s of ['AGENTS 2', 'JOBS 2', 'claude', 'paused', '2/3', 'Refactor ledger compaction', 'queued', '› Limit for claude set to 3'])
    expect(text).toContain(s);
  expect(lines.at(-1)).toContain(
    '↑↓ navigate   A add/authorize   +/- limit   P pause/resume   R revoke   S stop job   B pair   Q quit');
});

test('shortcuts shrink gracefully and always keep quit', () => {
  for (const w of [12, 16, 20, 30, 50, 70]) {
    const footer = plain(render(view(), w, 6)).at(-1)!;
    expect(footer).toMatch(/Q/);
  }
  expect(plain(render(view(), 70, 6)).at(-1)).toContain('S stop');
});

test('selection marks the right row and stays visible when scrolled', () => {
  const sel = plain(render(view({ selected: 3 }), 80, 20)).filter(l => l.startsWith('▌'));
  expect(sel).toHaveLength(1);
  expect(sel[0]).toContain('Review capacity tests');

  for (const h of [3, 5, 8, 12]) {
    const lines = plain(render(hostile, 60, h));
    const marked = lines.filter(l => l.startsWith('▌'));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain('T14');
  }
  const scrolled = plain(render(hostile, 60, 12)).join('\n');
  expect(scrolled).toMatch(/↑ \d+ more/);
  expect(scrolled).toMatch(/↓ \d+ more/);
});

test('out-of-range selection clamps; empty lists select nothing', () => {
  expect(plain(render(view({ selected: 99 }), 80, 20)).find(l => l.startsWith('▌'))).toContain('Review capacity tests');
  expect(plain(render(view({ selected: -5 }), 80, 20)).find(l => l.startsWith('▌'))).toContain('claude');
  const empty = plain(render(view({ agents: [], jobs: [], selected: 0 }), 80, 20));
  expect(empty.some(l => l.startsWith('▌'))).toBe(false);
});

test('empty state shows guidance, never invented data', () => {
  const text = plain(render({ node: '', connection: '', agents: [], jobs: [], selected: 0, message: '' }, 80, 14)).join('\n');
  expect(text).toContain('No agents yet · press A to authorize one');
  expect(text).toContain('No jobs');
  expect(text).toContain('AGENTS 0');
  expect(text).toContain('no node');
  expect(text).not.toMatch(/claude|codex|login|password/i);
});

test('shortcuts dim actions that do not apply to the selection', () => {
  const footer = (selected: number) => render(view({ selected }), 120, 8).split('\n').at(-1)!;
  const key = (frame: string, k: string) => frame.match(new RegExp(`\\x1b\\[([0-9;]*)m${k.replace(/[+]/g, '\\+')}`))![1];
  expect(key(footer(0), 'S')).not.toBe(key(footer(2), 'S'));
  expect(key(footer(0), 'P')).not.toBe(key(footer(2), 'P'));
  expect(key(footer(0), 'Q')).toBe(key(footer(2), 'Q'));
});

test('degenerate sizes are safe', () => {
  for (const [w, h] of [[0, 10], [10, 0], [-1, 5], [NaN, 5], [5, Infinity]])
    expect(render(view(), w, h)).toBe(h === Infinity ? render(view(), 5, 2048) : '');
  expect(plain(render(view(), 1, 1))).toEqual([expect.any(String)]);
  expect(plain(render(view(), 2.9, 2.9))).toHaveLength(2);
});

test('an unsupported provider reads as unsupported, not ready, and its controls are dimmed', () => {
  const v = view({
    agents: [
      { name: 'claude', state: 'Enabled', limit: 1, held: 0 },
      { name: 'codex', state: 'Unsupported', limit: 0, held: 0 },
    ],
    jobs: [], selected: 1, enabled: ['B'],
  });
  const frame = render(v, 120, 10);
  const lines = plain(frame);
  const row = lines.find(l => l.includes('codex'))!;
  expect(row).toContain('✕ Unsupported');
  expect(row).not.toMatch(/Enabled|ready|●/);
  const footer = frame.split('\n').at(-1)!;
  const style = (k: string) => footer.match(new RegExp(`\\x1b\\[([0-9;]*)m${k.replace(/[+]/g, '\\+')}`))![1];
  for (const k of ['A', '+/-', 'P', 'R', 'S']) expect(style(k)).not.toBe(style('Q'));
  for (const k of ['↑↓', 'B']) expect(style(k)).toBe(style('Q'));
  // The same keys light up when the caller says they act on the selection.
  const on = render({ ...v, selected: 0, enabled: ['B', '+/-', 'P', 'R'] }, 120, 10).split('\n').at(-1)!;
  const onStyle = (k: string) => on.match(new RegExp(`\\x1b\\[([0-9;]*)m${k.replace(/[+]/g, '\\+')}`))![1];
  for (const k of ['+/-', 'P', 'R']) expect(onStyle(k)).toBe(onStyle('Q'));
  for (const k of ['A', 'S']) expect(onStyle(k)).not.toBe(onStyle('Q'));
});

test('the pairing code stays whole and visible at every width and height', () => {
  const code = 'K7QX-92MD-4LZP';
  const v = view({ code, message: 'Confirm at https://kinetic.rayforcedb.com/pair' });
  for (let w = 1; w <= 130; w++)
    for (const h of [1, 2, 3, 6, 24]) {
      const lines = plain(render(v, w, h));
      expect(lines).toHaveLength(h);
      for (const line of lines) expect(cols(line)).toBe(w);
      const joined = lines.map(l => l.trim()).join('');
      if (Math.ceil(code.length / w) <= h) expect(joined).toContain(code);
    }
  expect(plain(render(v, 120, 10))[1]).toContain('Pairing code K7QX-92MD-4LZP');
  expect(plain(render(v, 20, 10))[1]).toContain('Code K7QX-92MD-4LZP');
  expect(plain(render(v, 8, 6)).slice(1, 3).map(l => l.trim())).toEqual(['K7QX-92M', 'D-4LZP']);
  // Without a code nothing changes.
  expect(render(view(), 40, 10)).toBe(render({ ...view(), code: '' }, 40, 10));
});

const projects = (on: string[] = []) => [
  { role: 'review', label: 'Reviews', on: on.includes('review') },
  { role: 'code', label: 'Code proposals', on: on.includes('code') },
  { role: 'test', label: 'Test proposals', on: on.includes('test') },
];

test('public task opt-in rows sit between agents and jobs and show each persisted choice', () => {
  const frame = render(view({ projects: projects(['code']), selected: 3 }), 100, 20);
  const lines = plain(frame);
  const text = lines.join('\n');
  expect(text).toContain('PUBLIC TASKS 1/3 on · tool-free · public repos');
  const row = (s: string) => lines.find(l => l.includes(s))!;
  expect(row('Reviews')).toMatch(/○ Off\s*$/);
  expect(row('Code proposals')).toMatch(/● On\s*$/);
  expect(row('Test proposals')).toMatch(/○ Off\s*$/);
  const order = ['AGENTS', 'codex', 'PUBLIC TASKS', 'Reviews', 'Test proposals', 'JOBS', 'Refactor ledger'].map(s => lines.findIndex(l => l.includes(s)));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  // Index 3 is the second project row; jobs shift down by three.
  expect(lines.filter(l => l.startsWith('▌'))).toEqual([expect.stringContaining('Code proposals')]);
  expect(plain(render(view({ projects: projects(), selected: 5 }), 100, 20)).find(l => l.startsWith('▌'))).toContain('Refactor ledger');
  expect(lines.at(-1)).toContain('O opt  B pair');
  expect(plain(render(view({ projects: projects() }), 120, 20)).at(-1)).toContain('S stop job   O opt in/out   B pair   Q quit');
  // Off by default means every row reads Off; nothing is implied on.
  const off = plain(render(view({ projects: projects() }), 100, 20)).join('\n');
  expect(off).toContain('PUBLIC TASKS 0/3 on');
  expect(off).not.toContain('● On');
});

test('without projects the renderer and legend are unchanged', () => {
  for (const [w, h] of [[120, 16], [40, 10], [16, 6]] as const) {
    expect(plain(render(view(), w, h)).at(-1)).not.toContain('O');
    expect(render(view(), w, h)).toBe(render({ ...view(), projects: undefined }, w, h));
  }
});

test('narrow TUI: opt-in rows fill every size, stay selectable, and keep O over other keys', () => {
  const v = view({ projects: projects(['review', 'test']), selected: 2, enabled: ['B', 'O'] });
  for (const p of [v, { ...hostile, projects: [{ role: 'x', label: '\x1b[31m界界界 evil‮', on: true }, ...projects()] }])
    for (let w = 1; w <= 130; w += 1)
      for (const h of [1, 2, 4, 7, 12, 24]) {
        const lines = plain(render(p, w, h));
        expect(lines).toHaveLength(h);
        for (const line of lines) expect(cols(line)).toBe(w);
        expect(lines.join('')).not.toMatch(/[\x00-\x1f‮]/);
      }
  for (const w of [12, 16, 20, 24, 30, 40]) {
    const lines = plain(render(v, w, 14));
    const marked = lines.filter(l => l.startsWith('▌'));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatch(/Rev|R…|●/);
    expect(lines.at(-1)).toMatch(/O/);
    expect(lines.at(-1)).toMatch(/Q/);
  }
  // Wide enough for labels: On/Off words. Narrower: the glyph alone still differs by state.
  const at = (w: number) => plain(render(v, w, 14));
  expect(at(24).find(l => l.includes('Reviews'))).toMatch(/● On/);
  expect(at(24).find(l => l.includes('Code'))).toMatch(/○ Off/);
  const tiny = at(12);
  expect(tiny.find(l => l.includes('Rev'))!.trimEnd()).toMatch(/●$/);
  expect(tiny.find(l => l.includes('Cod'))!.trimEnd()).toMatch(/○$/);
  // A short terminal scrolls to keep the selected project row visible.
  for (const h of [3, 5, 6]) {
    const sel = plain(render({ ...v, selected: 4 }, 30, h)).filter(l => l.startsWith('▌'));
    expect(sel).toHaveLength(1);
    expect(sel[0]).toContain('Test');
  }
});

test('O is lit only when the caller enables it for a selected project row', () => {
  const style = (frame: string, k: string) => frame.split('\n').at(-1)!.match(new RegExp(`\\x1b\\[([0-9;]*)m${k}`))![1];
  const onRow = render(view({ projects: projects(), selected: 2, enabled: ['B', 'O'] }), 120, 12);
  const onAgent = render(view({ projects: projects(), selected: 0, enabled: ['B', '+/-', 'P', 'R'] }), 120, 12);
  expect(style(onRow, 'O')).toBe(style(onRow, 'Q'));
  expect(style(onRow, 'P')).not.toBe(style(onRow, 'Q'));
  expect(style(onAgent, 'O')).not.toBe(style(onAgent, 'Q'));
  // With no explicit enabled list, scope decides.
  const scoped = render(view({ projects: projects(), selected: 3 }), 120, 12);
  expect(style(scoped, 'O')).toBe(style(scoped, 'Q'));
  expect(style(scoped, 'S')).not.toBe(style(scoped, 'Q'));
});
