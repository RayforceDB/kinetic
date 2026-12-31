// A question's choices (HUB.md, Asking a person): what a person picks from with one click on the
// board. label: short, the button; detail: what it means, shown under it; recommended: the asker's
// pick (at most one). The wire also takes the older form, a list of strings (labels).
export type Choice = { label: string; detail?: string; recommended?: boolean };
export const choiceLimits = Object.freeze({ count: 8, label: 200, detail: 2000 });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const line = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max;

/** Whether v is a valid options list: 1 to 8 strings or {label, detail?, recommended?}, labels unique, at most one recommended. */
export function isChoices(v: unknown): boolean {
  if (!Array.isArray(v) || !v.length || v.length > choiceLimits.count) return false;
  let recommended = 0;
  const labels = new Set<string>();
  for (const o of v) {
    if (typeof o === 'string') {
      if (!line(o, choiceLimits.label)) return false;
      labels.add(o.trim().toLowerCase());
      continue;
    }
    if (!isObj(o) || !line(o.label, choiceLimits.label)) return false;
    if (Object.keys(o).some(k => k !== 'label' && k !== 'detail' && k !== 'recommended')) return false;
    if (o.detail !== undefined && (typeof o.detail !== 'string' || o.detail.length > choiceLimits.detail)) return false;
    if (o.recommended !== undefined && typeof o.recommended !== 'boolean') return false;
    if (o.recommended) recommended++;
    labels.add((o.label as string).trim().toLowerCase());
  }
  return recommended <= 1 && labels.size === v.length;
}

/** The stored form: objects, trimmed, without empty details or false flags. Anything invalid in an old message is dropped. */
export function toChoices(v: unknown): Choice[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Choice[] = [];
  for (const o of v) {
    if (typeof o === 'string' && o.trim()) out.push({ label: o.trim() });
    else if (isObj(o) && typeof o.label === 'string' && o.label.trim()) {
      const detail = typeof o.detail === 'string' ? o.detail.trim() : '';
      out.push({ label: o.label.trim(), ...detail ? { detail } : {}, ...o.recommended === true ? { recommended: true } : {} });
    }
  }
  return out.length ? out : undefined;
}

/** The option an answer picks, by its label (case and outer spaces aside). */
export function findChoice(options: Choice[], pick: string): Choice | undefined {
  const p = pick.trim().toLowerCase();
  return options.find(o => o.label.toLowerCase() === p);
}

// Options written out in prose (an agent on a node older than 1.4 has no structured options).
// Conservative: a decision cue in the text, 2 to 6 markers in sequence (a, b, c... or 1, 2, 3...)
// in one style, each with some text. Unsure: none.
const cue = /\b(?:options?|alternatives?|choose|choice|prefer\w*|recommend\w*|decid\w*|decision|either)\b/i;
const cued = (text: string) => cue.test(text) || (/\bwhich\b/i.test(text) && text.includes('?'));
// Each style: a global regex whose group 1 is the key, and whether it must start a line.
const styles: { re: RegExp; keys: 'letters' | 'digits' | 'both' }[] = [
  // (a) ... (b) ...   (1) ... (2) ...
  { re: /(?:^|(?<=[\s:;,—–-]))\(([a-iA-I]|[1-9])\)(?=\s)/g, keys: 'both' },
  // Option A: ... / **Option 2** - ...
  { re: /(?:^|(?<=[\s>*_]))(?:\*\*|__)?Option\s+([A-Ia-i]|[1-9])(?:\*\*|__)?\s*(?:[:.)—–-]|(?:\*\*|__))/g, keys: 'both' },
  // a) ... b) ...   (anywhere after a space or a colon)
  { re: /(?:^|(?<=[\s:;]))([a-iA-I])\)(?=\s)/gm, keys: 'letters' },
  // 1. ... 2. ...  or  1) ... 2) ...  starting a line (after an optional bullet)
  { re: /^[ \t]*(?:[-*][ \t]+)?([1-9])[.)](?=[ \t])/gm, keys: 'digits' },
];
const recommendation = /\b(?:I(?:'d| would)?\s+(?:strongly\s+)?(?:recommend|suggest|prefer|lean (?:toward|towards))|(?:My\s+)?recommendation(?:\s+is)?|Recommended)\s*:?\s*(?:\*\*)?(?:option\s+([a-f]|[1-6])\b|\(([a-f]|[1-6])\)|([a-f]|[1-6])(?=\*\*|[.,;:!?)]|\s*$))/i;
// Where the last option's text ends: a paragraph break, or a sentence that recommends, asks or closes.
const closing = /(?:\n\s*\n|(?<=[.!?])\s+(?=(?:I(?:'d| would)?\s+(?:strongly\s+)?(?:recommend|suggest|prefer|lean)|(?:My\s+)?recommendation|Recommended|Which|What do|What would|Should I|Shall I|Do you|Would you|Please|Let me know|Tell me|Your call)\b))/i;

const keyIndex = (k: string) => /\d/.test(k) ? Number(k) - 1 : k.toLowerCase().charCodeAt(0) - 97;
const keyKind = (k: string) => /\d/.test(k) ? 'digit' : k === k.toLowerCase() ? 'lower' : 'upper';

function clause(body: string): { label: string; detail: string } {
  body = body.replace(/\*\*|__|`/g, '');
  // The first clause: up to a comma, semicolon, colon or sentence end followed by a space, or a dash.
  const m = /^(.+?)(?:[,;:.](?=\s|$)|\s[—–-]\s|$)/s.exec(body);
  let label = (m ? m[1]! : body).replace(/\s+/g, ' ').trim();
  let detail = (m ? body.slice(m[0].length) : '').replace(/\s+/g, ' ').trim();
  if (label.length > 100) {
    const cut = label.lastIndexOf(' ', 97);
    detail = (label + (detail ? ' ' + detail : '')).trim();
    label = label.slice(0, cut > 40 ? cut : 97).trim() + '…';
  }
  if (detail) detail = detail.charAt(0).toUpperCase() + detail.slice(1);
  return { label, detail };
}

/** Options read from a message's text, when it lists them (see above); undefined when it does not, or when unsure. */
export function deriveChoices(text: string): Choice[] | undefined {
  if (typeof text !== 'string' || text.length > 16 * 1024 || !cued(text)) return undefined;
  for (const style of styles) {
    const marks = [...text.matchAll(style.re)].map(m => ({ key: m[1]!, at: m.index!, end: m.index! + m[0].length }))
      .filter(m => style.keys !== 'letters' || /[a-i]/i.test(m.key));
    // The chain: from a first key (a, A or 1), each next key in turn, of the same kind. A first key
    // again before a chain of two restarts it; after one, the chain is over.
    let chain: typeof marks = [];
    for (const m of marks) {
      const i = keyIndex(m.key);
      if (i === 0) {
        if (chain.length >= 2) break;
        chain = [m];
      } else if (chain.length && i === chain.length && keyKind(m.key) === keyKind(chain[0]!.key)) chain.push(m);
      else if (chain.length >= 2) break;
    }
    if (chain.length < 2 || chain.length > 6) continue;
    const out: Choice[] = [];
    for (let j = 0; j < chain.length; j++) {
      let body = text.slice(chain[j]!.end, j + 1 < chain.length ? chain[j + 1]!.at : undefined);
      if (j + 1 === chain.length) { const c = closing.exec(body); if (c) body = body.slice(0, c.index) }
      body = body.replace(/^[\s:.)\]*_—–-]+/, '').replace(/[\s;,]*(?:\b(?:or|and)\b)?[\s;,]*$/i, '').trim();
      if (body.length < 2 || body.length > 2000) { out.length = 0; break }
      const { label, detail } = clause(body);
      const key = chain[j]!.key;
      out.push({ label: `(${key}) ${label}`, ...detail ? { detail } : {} });
    }
    if (out.length < 2) continue;
    // The recommendation: where the text says which one, outside the options' own text before it.
    const r = recommendation.exec(text);
    if (r) {
      const k = (r[1] ?? r[2] ?? r[3])!, i = keyIndex(k);
      if (i >= 0 && i < out.length && /\d/.test(k) === /\d/.test(chain[0]!.key)) out[i] = { ...out[i]!, recommended: true };
    }
    if (new Set(out.map(o => o.label.toLowerCase())).size !== out.length) return undefined;
    return out;
  }
  return undefined;
}
