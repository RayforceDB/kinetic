// A message's Markdown, read into blocks for ui.tsx to draw as elements: never HTML, whoever wrote it. The part of GitHub's
// Markdown that agents and people write in rooms: headings, lists (nested, tasks), tables, quotes, code, rules, emphasis,
// links, pictures; and what is this hub's own: owner/repo#12, #12 in an item's room, #owner/repo/12. A new line is one.
export type Inline =
  | { t: "text"; s: string } | { t: "code"; s: string } | { t: "b" | "i" | "s"; c: Inline[] }
  | { t: "a"; href: string; c: Inline[] } | { t: "ref"; room: string; s: string }
  /** own: a picture the hub keeps (attachments.ts), with its size where the message has it. */
  | { t: "pic"; src: string; alt: string; own: boolean; w?: number; h?: number };
export type Align = "left" | "center" | "right" | null;
export type Block =
  | { t: "p" | "h"; c: Inline[]; level?: number } | { t: "quote"; b: Block[] } | { t: "hr" }
  | { t: "code"; lang: string; s: string }
  | { t: "list"; start: number | null; items: { done: boolean | null; b: Block[] }[] }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] };
/** repo: whose #12 is meant. origin: the hub's own, whose /f/ pictures are shown. */
export type Where = { repo?: string; origin?: string };

const DEEP = 8;
const OWN = /^(https?:\/\/[A-Za-z0-9.:-]{1,253})?\/f\/[A-Za-z0-9_-]{22}\.(?:png|jpg|gif|webp)$/;
const TOKEN = {
  escape: /\\([!-/:-@[-`{-~])/y,
  link: /(!?)\[([^\]\n]{0,400})\]\(\s*<?([^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*)>?(?:\s+"[^"\n]*")?\s*\)/y,
  angle: /<(https?:\/\/[^\s<>]+)>/y,
  url: /https?:\/\/[^\s<>"`|]+/y,
  item: /([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})#(\d{1,9})(?!\w)/y,
  room: /#([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}\/\d{1,9})(?![\w/])/y,
  number: /#(\d{1,9})(?!\w)/y,
};
const at = (re: RegExp, s: string, i: number) => { re.lastIndex = i; return re.exec(s); };
const web = (u: string) => /^https?:\/\/[^/]/i.test(u);

/** Where the emphasis opened before i ends, code and escapes passed over; -1 when nowhere. */
function closing(s: string, i: number, mark: string): number {
  for (let k = i; k < s.length; k++) {
    const ch = s[k]!;
    if (ch === "\\") { k++; continue; }
    if (ch === "`") {
      const run = /`+/y, m = at(run, s, k)!, end = s.indexOf(m[0], k + m[0].length);
      k = end < 0 ? k + m[0].length - 1 : end + m[0].length - 1;
      continue;
    }
    if (ch !== mark[0]) continue;
    let n = 1;
    while (s[k + n] === ch) n++;
    const fits = mark.length === 1 ? n !== 2 : n >= 2;
    if (fits && k > i && !/\s/.test(s[k - 1]!) && !(ch === "_" && /\w/.test(s[k + n] ?? ""))) return n > mark.length ? k + n - mark.length : k;
    k += n - 1;
  }
  return -1;
}

export function inline(s: string, where: Where = {}, deep = 0): Inline[] {
  const out: Inline[] = [], none = new Set<string>();
  let text = "";
  const put = (x: Inline) => { if (text) { out.push({ t: "text", s: text }); text = ""; } out.push(x); };
  for (let i = 0; i < s.length;) {
    const ch = s[i]!, before = i ? s[i - 1]! : " ";
    let m: RegExpExecArray | null;
    if (ch === "\\" && (m = at(TOKEN.escape, s, i))) { text += m[1]; i += 2; continue; }
    if (ch === "`") {
      const run = at(/`+/y, s, i)![0];
      let end = none.has(run) ? -1 : i + run.length;
      while (end >= 0) { end = s.indexOf(run, end); if (end < 0 || s[end + run.length] !== "`") break; while (s[end] === "`") end++; }
      if (end < 0) { none.add(run); text += run; i += run.length; continue; }
      const code = s.slice(i + run.length, end);
      put({ t: "code", s: code.length > 2 && code.startsWith(" ") && code.endsWith(" ") ? code.slice(1, -1) : code });
      i = end + run.length;
      continue;
    }
    if ((ch === "[" || ch === "!") && (m = at(TOKEN.link, s, i))) {
      const url = m[3]!, own = OWN.exec(url), alt = m[2]!;
      if (m[1] && (own ? !own[1] || own[1] === where.origin : false)) {
        const size = /(\d{1,5})x(\d{1,5})/.exec(alt);
        put({ t: "pic", src: url, alt, own: true, ...size ? { w: Number(size[1]), h: Number(size[2]) } : {} });
        i += m[0].length; continue;
      }
      if (web(url)) {
        // Somebody else's picture is a link: loading it would tell its server who reads the room.
        put(m[1] ? { t: "pic", src: url, alt, own: false } : { t: "a", href: url, c: deep < DEEP ? inline(alt || url, {}, DEEP) : [{ t: "text", s: alt || url }] });
        i += m[0].length; continue;
      }
    }
    if (ch === "<") {
      if ((m = at(TOKEN.angle, s, i))) { put({ t: "a", href: m[1]!, c: [{ t: "text", s: m[1]! }] }); i += m[0].length; continue; }
      if ((m = at(/<br\s*\/?>/iy, s, i))) { text += "\n"; i += m[0].length; continue; }
    }
    if (ch === "h" && !/\w/.test(before) && (m = at(TOKEN.url, s, i))) {
      let u = m[0].replace(/[.,;:!?'*_~]+$/, "");
      while (u.endsWith(")") && u.split(")").length > u.split("(").length) u = u.slice(0, -1).replace(/[.,;:!?'*_~]+$/, "");
      if (web(u)) { put({ t: "a", href: u, c: [{ t: "text", s: short(u) }] }); i += u.length; continue; }
    }
    if ((ch === "*" || ch === "_" || ch === "~") && deep < DEEP) {
      const mark = s.startsWith(ch + ch, i) ? ch + ch : ch === "~" ? "" : ch;
      if (mark && !none.has(mark) && /\S/.test(s[i + mark.length] ?? " ") && !(ch === "_" && /\w/.test(before))) {
        const end = closing(s, i + mark.length, mark);
        if (end > 0) {
          put({ t: ch === "~" ? "s" : mark.length === 2 ? "b" : "i", c: inline(s.slice(i + mark.length, end), where, deep + 1) });
          i = end + mark.length; continue;
        }
        none.add(mark);
      }
      // The whole run, so that ** without an end is not read as * twice.
      const run = mark || ch;
      text += run; i += run.length; continue;
    }
    if (ch === "#" && !/[\w/&]/.test(before)) {
      if ((m = at(TOKEN.room, s, i))) { put({ t: "ref", room: "#" + m[1]!, s: m[0] }); i += m[0].length; continue; }
      if (where.repo && (m = at(TOKEN.number, s, i))) { put({ t: "ref", room: `#${where.repo}/${m[1]}`, s: m[0] }); i += m[0].length; continue; }
    }
    if (/[A-Za-z0-9]/.test(ch) && !/[\w@/.#-]/.test(before)) {
      if ((m = at(TOKEN.item, s, i))) { put({ t: "ref", room: `#${m[1]}/${m[2]}`, s: m[0] }); i += m[0].length; continue; }
      // On to the word's end at once: no other token begins inside it.
      const word = at(/[A-Za-z0-9]+/y, s, i)![0];
      text += word; i += word.length; continue;
    }
    text += ch; i++;
  }
  if (text) out.push({ t: "text", s: text });
  return out;
}
/** A GitHub issue's or pull request's address as owner/repo#12; any other as it is, without its scheme. */
function short(u: string) {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(#.*)?$/.exec(u);
  return m ? `${m[1]}#${m[2]}${m[3] ? " (comment)" : ""}` : u.replace(/^https?:\/\//, "");
}

const FENCE = /^( {0,3})(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;
const HEAD = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
const RULE = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( *)([-*+•]|\d{1,9}[.)])( +)(?=\S)/;
const DELIM = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;
const cells = (line: string) => {
  const out: string[] = [];
  let cell = "", code = false;
  const l = line.trim().replace(/^\|/, "");
  for (let i = 0; i < l.length; i++) {
    if (l[i] === "\\" && l[i + 1] === "|") { cell += "|"; i++; continue; }
    if (l[i] === "`") code = !code && l.indexOf("`", i + 1) > 0;
    if (l[i] === "|" && !code) { out.push(cell.trim()); cell = ""; } else cell += l[i];
  }
  if (cell.trim()) out.push(cell.trim());
  return out;
};
const tableAt = (lines: string[], i: number) => lines[i]!.includes("|") && !!lines[i + 1]?.includes("-") && lines[i + 1]!.includes("|")
  && DELIM.test(lines[i + 1]!) && cells(lines[i]!).length === cells(lines[i + 1]!).length;
const begins = (lines: string[], i: number) => {
  const l = lines[i]!, item = ITEM.exec(l);
  return FENCE.test(l) || HEAD.test(l) || RULE.test(l) || QUOTE.test(l) || tableAt(lines, i) || !!item && (!/\d/.test(item[2]!) || parseInt(item[2]!) === 1);
};

export function parse(text: string, where: Where = {}): Block[] {
  return blocks(text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/^\t+/, (t) => "    ".repeat(t.length))), where, 0);
}
function blocks(lines: string[], where: Where, deep: number): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < lines.length;) {
    const l = lines[i]!;
    let m: RegExpExecArray | null;
    if (!l.trim()) { i++; continue; }
    if ((m = FENCE.exec(l))) {
      const pad = m[1]!.length, end = new RegExp(`^ {0,3}${m[2]![0]}{${m[2]!.length},} *$`), code: string[] = [];
      for (i++; i < lines.length && !end.test(lines[i]!); i++) code.push(lines[i]!.replace(new RegExp(`^ {0,${pad}}`), ""));
      i++;
      out.push({ t: "code", lang: m[3]!.toLowerCase(), s: code.join("\n") });
      continue;
    }
    if ((m = HEAD.exec(l))) { out.push({ t: "h", level: m[1]!.length, c: inline(m[2]!.replace(/\s+#+\s*$/, "").trim(), where) }); i++; continue; }
    if (RULE.test(l)) { out.push({ t: "hr" }); i++; continue; }
    if (deep < DEEP && QUOTE.test(l)) {
      const q: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]!); i++) q.push(lines[i]!.replace(QUOTE, ""));
      out.push({ t: "quote", b: blocks(q, where, deep + 1) });
      continue;
    }
    if (tableAt(lines, i)) {
      const head = cells(l), align = cells(lines[i + 1]!).map((c): Align => c.startsWith(":") ? c.endsWith(":") ? "center" : "left" : c.endsWith(":") ? "right" : null);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && lines[i]!.trim() && lines[i]!.includes("|"); i++) { const r = cells(lines[i]!); rows.push(head.map((_, k) => inline(r[k] ?? "", where))); }
      out.push({ t: "table", align, head: head.map((c) => inline(c, where)), rows });
      continue;
    }
    if (deep < DEEP && (m = ITEM.exec(l))) {
      const indent = m[1]!.length, numbered = /\d/.test(m[2]!), items: { done: boolean | null; b: Block[] }[] = [];
      while (i < lines.length) {
        const it = ITEM.exec(lines[i]!);
        if (!it || it[1]!.length > indent + 1 || it[1]!.length < indent || /\d/.test(it[2]!) !== numbered || RULE.test(lines[i]!)) break;
        const inner = it[1]!.length + it[2]!.length + Math.min(it[3]!.length, 4), body = [lines[i]!.slice(inner)];
        for (i++; i < lines.length; i++) {
          const n = lines[i]!, pad = n.length - n.trimStart().length;
          if (!n.trim()) {
            // An empty line ends the item unless more of it follows.
            const next = lines.slice(i + 1).find((x) => x.trim());
            if (next === undefined || next.length - next.trimStart().length < Math.min(inner, indent + 2)) break;
            body.push(""); continue;
          }
          if (pad >= Math.min(inner, indent + 2)) { body.push(n.slice(Math.min(pad, inner))); continue; }
          if (begins(lines, i) || ITEM.test(n) || !lines[i - 1]!.trim()) break;
          body.push(n.trimStart());
        }
        const box = /^\[([ xX])\] +/.exec(body[0]!);
        if (box) body[0] = body[0]!.slice(box[0].length);
        items.push({ done: box ? box[1] !== " " : null, b: blocks(body, where, deep + 1) });
        // Empty lines between items keep one list.
        let k = i;
        while (k < lines.length && !lines[k]!.trim()) k++;
        const next = k < lines.length ? ITEM.exec(lines[k]!) : null;
        if (next && next[1]!.length === indent && /\d/.test(next[2]!) === numbered) i = k;
      }
      out.push({ t: "list", start: numbered ? parseInt(m[2]!) : null, items });
      continue;
    }
    const p = [l];
    for (i++; i < lines.length && lines[i]!.trim() && !begins(lines, i); i++) p.push(lines[i]!);
    out.push({ t: "p", c: inline(p.join("\n").trimEnd(), where) });
  }
  return out;
}

const words = (c: Inline[]): string => c.map((x) => x.t === "pic" ? "[picture]" : "c" in x ? words(x.c) : x.s).join("");
const said = (b: Block): string => b.t === "hr" ? "" : b.t === "code" ? b.s : b.t === "quote" ? b.b.map(said).join(" ") : b.t === "list" ? b.items.map((x) => x.b.map(said).join(" ")).join("; ")
  : b.t === "table" ? [b.head, ...b.rows].map((r) => r.map(words).join(", ")).join("; ") : words(b.c);
/** What a message says, for one line of a preview or a quote: without its marks, its pictures as [picture]. */
export const plain = (text: string) => parse(text.slice(0, 1500)).map(said).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();

/** How much is said in a part of a message, in letters. */
const size = (x: unknown): number => Array.isArray(x) ? x.reduce((n: number, y) => n + size(y), 0)
  : x && typeof x === "object" ? Object.entries(x).reduce((n, [k, v]) => n + (k === "s" ? String(v).length : typeof v === "object" ? size(v) : 0), 0) : 0;
/** A long message is shown by how it begins: how many of its blocks, and how many minutes the whole takes to read. Null: it is short. */
export function fold(b: Block[]): { first: number; minutes: number; clamp: boolean } | null {
  const sizes = b.map(size), all = sizes.reduce((n, x) => n + x, 0);
  if (all <= 700 && b.length <= 9) return null;
  let first = 0, said = 0;
  // A heading says nothing without what it is over.
  while (first < b.length && (said < 160 || b[first - 1]!.t === "h")) said += sizes[first++]!;
  const clamp = said > 700;
  if (!clamp && all - said < 200) return null;
  return { first, minutes: Math.max(1, Math.round(all / 1100)), clamp };
}

/** How a message begins, in one line: without the lines a report opens with for the hub alone (CLAIM: references). */
export function teaser(text: string, most: number): string {
  const line = plain(text.replace(/^(?:[ \t]*CLAIM:[^\n]*(?:\n\s*|$))+/, "") || text);
  return line.length > most ? `${line.slice(0, most)}…` : line;
}
