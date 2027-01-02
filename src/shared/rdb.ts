import { lstatSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync, openSync, fsyncSync, closeSync, cpSync, chmodSync, mkdtempSync } from 'node:fs';
import { homedir } from 'node:os';
import { dlopen } from 'bun:ffi';
import { lockFile, Locked } from './lock';
import { isAbsolute, join } from 'node:path';
import { openRay, NAME, RayError, rayDay, dayName, type Aof, type Column, type Ray, type Table, type Value } from './ray';
import type { Col, TableSpec } from './tables';

// The hub's database: Rayforce, inside the hub's process (design/work-graph.md, Storage).
//
// Tables live in Rayforce. In a database with a directory they are splayed tables of a generation
// (`gen-N/TABLE/`), mapped when the database opens; a change moves a table into memory and leaves
// its files as they were. Every transaction is one record of the generation's AOF, committed (and
// fsynced) before it returns: the record holds the rows it put and the keys it deleted, as data,
// so applying it again gives the same tables under any build of the hub. A checkpoint writes every
// table into the next generation, points CURRENT at it and starts its AOF; opening maps the
// generation CURRENT names and applies its AOF. A database without a directory (tests) is the same
// tables in memory only.
//
// The library has one runtime for a process, so every database of the process shares it: each
// binds its tables under its own prefix (`d3_task`). Source names a table as `$task` and a
// parameter as `@name`; parameters are bound as values, never written into source.

const I64_NULL = -9223372036854775808n;
/** Keys a `select` reads as its own: a column of that name cannot be projected by name. */
const QUERY_WORDS = new Set(['by', 'from', 'where', 'take', 'asc', 'desc']);
/** A parameter in source: `@name`. */
const PARAM = /@([A-Za-z_][A-Za-z0-9_]*)/g;

export type Param = number | string | boolean | null | bigint | readonly (number | string)[];
export type Params = Record<string, Param>;
export type Row = Record<string, any>;

/** A condition on one column, for `find`, `update` and `delete`. A plain value means equality; null means the column is null. */
export type Cond =
  | Param
  | { op: 'ci'; v: string }
  | { op: 'ne'; v: Param }
  | { op: 'null' }
  | { op: 'notnull' }
  | { op: 'in'; v: readonly (number | string)[] }
  | { op: 'notin'; v: readonly (number | string)[] }
  | { op: 'gt' | 'ge' | 'lt' | 'le'; v: number | string }
  | { op: 'range'; after: number; to: number }
  | { op: 'like'; v: string }
  | { op: 'raw'; src: string; params?: Params };
/** Column conditions, all of which hold; the key `$raw` holds a Rayfall condition (`raw`). */
export type Where = Record<string, Cond>;

export const ci = (v: string): Cond => ({ op: 'ci', v });
export const ne = (v: Param): Cond => ({ op: 'ne', v });
export const isNull: Cond = { op: 'null' };
export const notNull: Cond = { op: 'notnull' };
export const oneOf = (v: readonly (number | string)[]): Cond => ({ op: 'in', v });
export const noneOf = (v: readonly (number | string)[]): Cond => ({ op: 'notin', v });
export const gt = (v: number | string): Cond => ({ op: 'gt', v });
/** Above `after`, up to and with `to`. */
export const range = (after: number, to: number): Cond => ({ op: 'range', after, to });
export const ge = (v: number | string): Cond => ({ op: 'ge', v });
export const lt = (v: number | string): Cond => ({ op: 'lt', v });
export const le = (v: number | string): Cond => ({ op: 'le', v });
/** SQL LIKE: `%` any run, `_` one character. Case-sensitive, as Rayforce's `like`. */
export const like = (v: string): Cond => ({ op: 'like', v });
/** A Rayfall condition over the table's columns, with its own parameters: `{...raw(src,params), col:v}`. */
export const raw = (src: string, params?: Params): Where => ({ $raw: { op: 'raw', src, params } });

export type Order = string | readonly (readonly [string, 'asc' | 'desc'])[];
export interface FindOptions { order?: Order; limit?: number; cols?: string[] }

/** Where the shared library is: `KINETIC_RAYFORCE_LIB`, the images' place, or the developer's build (scripts/rayforce.sh). */
export function rayLibrary(): string {
  const candidates = [process.env.KINETIC_RAYFORCE_LIB, '/usr/local/lib/kinetic/librayforce.so', join(homedir(), '.cache', 'kinetic', 'rayforce', 'librayforce.so')];
  // Found, it is said in the environment, so the processes this one starts find it wherever their HOME is.
  for (const c of candidates) if (c && existsSync(c)) { process.env.KINETIC_RAYFORCE_LIB = c; return c; }
  throw new Error('librayforce.so was not found: build it with scripts/rayforce.sh, or set KINETIC_RAYFORCE_LIB');
}

let shared: Ray | null = null;
let databases = 0;
/** The test mode's directories (KINETIC_RDB_TEST_DIR), removed when the process exits. */
const scratches = new Set<string>();
/**
 * The test mode's directory (KINETIC_RDB_TEST_DIR), or null when it is not set. It must be absolute:
 * a relative one (`1`, set as if it were a switch) would put the databases in the working directory.
 */
export function rdbTestDir(): string | null {
  const dir = process.env.KINETIC_RDB_TEST_DIR;
  if (!dir) return null;
  if (!isAbsolute(dir)) throw new Error(`KINETIC_RDB_TEST_DIR must be an absolute directory, such as one from mktemp -d, not ${JSON.stringify(dir)}`);
  return dir;
}
/** The process's runtime, started on first use. */
export function runtime(): Ray {
  if (shared === null) shared = openRay({ library: rayLibrary(), cores: Number(process.env.KINETIC_RAYFORCE_CORES ?? 2) });
  return shared;
}

/** One table's change in a transaction: rows put (by key) or keys deleted; what the AOF holds, and what applyOps takes. */
export type Op = { t: string; put?: Row[]; del?: unknown[][] };

/** Constraint errors, which the hub's code and tests know by their text (UNIQUE constraint failed: table.col, NOT NULL constraint failed: ...). */
export class ConstraintError extends Error {
  constructor(message: string) { super(message); this.name = 'ConstraintError'; }
}

export interface RdbOptions {
  /** The database's directory; without one it lives in memory only. */
  dir?: string;
  /** Checkpoint after this many committed transactions (default 20,000). */
  checkpointEvery?: number;
  /** The tables. A table marked `history` is kept by day on disk. */
  tables: Record<string, TableSpec>;
}

/** Where a database keeps the counters of its `strict` autoincrement columns (an id is never given twice, even after its row is deleted). */
export const SEQ_TABLE: TableSpec = { name: 'rdb_seq', key: ['name'], cols: [{ name: 'name', type: 'text', notNull: true }, { name: 'seq', type: 'int', notNull: true }] };

export class Rdb {
  readonly ray: Ray;
  readonly tables: Record<string, TableSpec>;
  /** The table kept by day on disk (`history`), if any. */
  private readonly history: string | null;
  readonly prefix: string;
  readonly dir: string | null;
  private readonly counters = new Map<string, number>();
  private depth = 0;
  /** The running outer transaction's token (transaction), null outside one. */
  private txToken: object | null = null;
  private ops: Op[] = [];
  private undo: (() => void)[] = [];
  private savedCounters: Map<string, number> | null = null;
  private aof: Aof | null = null;
  private gen = 0;
  private sinceCheckpoint = 0;
  private readonly checkpointEvery: number;
  private closed = false;
  private readonly sources = new Map<string, string>();
  /** How often each table's rows changed (changed), and how often rows of the history that were there did. */
  private readonly versions = new Map<string, number>();
  private rewrites = 0;
  /** The highest key the history was seen with: rows above it are new, any other put changes the history. */
  private newest = 0;
  private readonly memos = new Map<string, { at: string; value: unknown }>();
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  constructor(options: RdbOptions) {
    this.ray = runtime();
    this.prefix = `d${++databases}_`;
    const tables = options.tables;
    this.tables = Object.values(tables).some((t) => t.strict) ? { ...tables, [SEQ_TABLE.name]: SEQ_TABLE } : tables;
    this.history = Object.values(this.tables).find((t) => t.history)?.name ?? null;
    // KINETIC_RDB_TEST_DIR (tests only): every database without a directory gets one there, with a
    // checkpoint every KINETIC_RDB_TEST_CHECKPOINT transactions, so the whole suite runs through the
    // AOF, checkpoints and the partitioned history. Under `bun test` the run's directory inside it is
    // removed when the tests end (rdb-test-run.ts): that runner does not run the 'exit' handlers.
    const testDir = options.dir === undefined ? rdbTestDir() : null;
    if (testDir) {
      mkdirSync(testDir, { recursive: true });
      this.scratch = mkdtempSync(join(testDir, 'rdb-'));
      if (scratches.size === 0) process.once('exit', () => { for (const d of scratches) rmSync(d, { recursive: true, force: true }); });
      scratches.add(this.scratch);
    }
    this.dir = options.dir ?? this.scratch;
    this.checkpointEvery = options.checkpointEvery ?? (this.scratch ? Number(process.env.KINETIC_RDB_TEST_CHECKPOINT ?? 25) : 20_000);
    if (this.dir === null) {
      for (const spec of Object.values(this.tables)) this.create(spec);
    } else {
      this.openDir(this.dir);
    }
    this.loadCounters();
    if (this.history) this.newest = this.maxOf(this.history, this.spec(this.history).key[0]!);
  }

  /** The bound name of a table. */
  t(table: string): string {
    if (!(table in this.tables)) throw new Error(`no such table: ${table}`);
    return this.prefix + table;
  }

  spec(table: string): TableSpec {
    const spec = this.tables[table];
    if (!spec) throw new Error(`no such table: ${table}`);
    return spec;
  }

  // ---------- reading ----------

  /** Source with `$table` and `@param` resolved; the parameters bound. */
  private prepare(src: string, params: Params = {}): string {
    const names: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      if (!NAME.test(k)) throw new Error(`not a parameter name: ${k}`);
      const bound = `${this.prefix}p_${k}`;
      this.bindParam(bound, v);
      names[k] = bound;
    }
    let out = this.sources.get(src);
    if (out === undefined) {
      out = src.replace(/\$([a-z_]+)/g, (_, t) => this.t(t));
      this.sources.set(src, out);
    }
    return out.replace(PARAM, (m, k) => {
      if (!(k in names)) throw new Error(`parameter @${k} was not given`);
      return names[k]!;
    });
  }

  private bindParam(name: string, v: Param): void {
    if (Array.isArray(v)) {
      const holder = `${name}_v`;
      if (v.every((x) => typeof x === 'number')) this.ray.bind(holder, { v: { type: 'i64', data: BigInt64Array.from(v as number[], (x) => BigInt(Math.trunc(x))) } });
      else this.ray.bind(holder, { v: { type: 'str', data: v.map((x) => String(x)) } });
      this.ray.run(`(set ${name} (at ${holder} 'v))`);
      return;
    }
    if (v === null || v === undefined) return this.ray.set(name, null);
    if (typeof v === 'bigint') return this.ray.set(name, { type: 'i64', value: v });
    if (typeof v === 'boolean') return this.ray.set(name, { type: 'i64', value: v ? 1n : 0n });
    if (typeof v === 'number') return Number.isInteger(v) ? this.ray.set(name, { type: 'i64', value: BigInt(v) }) : this.ray.set(name, { type: 'f64', value: v });
    return this.ray.set(name, { type: 'str', value: String(v) });
  }

  /** Evaluates Rayfall and gives its value as it comes. */
  q(src: string, params?: Params): Value {
    return this.ray.query(this.prepare(src, params));
  }
  /** Evaluates Rayfall for its effect. */
  run(src: string, params?: Params): void {
    this.ray.run(this.prepare(src, params));
  }
  /** A scalar result as a number (null for a null). */
  num(src: string, params?: Params): number | null {
    return scalar(this.q(src, params)) as number | null;
  }

  /** Rows of a query's table. Text columns of `table` that may be null read '' as null; so do those named in `nulls`. */
  all<T = Row>(src: string, params?: Params, hint?: { table?: string; nulls?: string[] }): T[] {
    const result = this.q(src, params);
    if (result === null || typeof result !== 'object' || !('rows' in result)) throw new RayError('type', 'the query did not return a table');
    return toRows(result as Table, nullableText(hint?.table ? this.tables[hint.table] : undefined, hint?.nulls)) as T[];
  }
  one<T = Row>(src: string, params?: Params, hint?: { table?: string; nulls?: string[] }): T | null {
    return this.all<T>(src, params, hint)[0] ?? null;
  }

  /**
   * The Rayfall selecting the rows of `table` that `where` admits. Private: its parameters are named
   * within the one query, so the source of two results put together would share names.
   */
  private select(table: string, where: Where = {}, cols?: string[]): { src: string; params: Params } {
    // A partitioned table has the virtual column `date`: rows are read with the table's own columns.
    if ((!cols || !cols.length) && this.parted(table)) cols = this.spec(table).cols.map((c) => c.name);
    const proj = cols && cols.length && !cols.some((c) => QUERY_WORDS.has(c)) ? ' ' + cols.map((c) => `${c}: ${c}`).join(' ') : '';
    // Rayforce evaluates every part of an `and` over every row. Over the history, the parts that build or search
    // a text for each row (lower, like) see only the rows the others admit.
    if (this.parted(table) && !where.$raw) {
      const slow = Object.entries(where).filter(([, c]) => c !== null && typeof c === 'object' && !Array.isArray(c) && ['ci', 'like'].includes((c as { op?: string }).op ?? ''));
      if (slow.length && slow.length < Object.keys(where).length) {
        const names = new Set(slow.map(([k]) => k));
        const all = this.compileWhere(table, Object.fromEntries([...Object.entries(where).filter(([k]) => !names.has(k)), ...slow]));
        const cut = all.parts.length - slow.length, and = (parts: string[]) => (parts.length === 1 ? parts[0]! : `(and ${parts.join(' ')})`);
        return { src: `(select {from: (select {from: $${table} where: ${and(all.parts.slice(0, cut))}${proj}}) where: ${and(all.parts.slice(cut))}${proj}})`, params: all.params };
      }
    }
    const { cond, params } = this.compileWhere(table, where);
    const src = cond === null && !proj ? `$${table}` : `(select {from: $${table}${cond === null ? '' : ` where: ${cond}`}${proj}})`;
    return { src, params };
  }

  find<T = Row>(table: string, where: Where = {}, options: FindOptions = {}): T[] {
    // Filter, order and limit over whole rows; project last, so an order column need not be among the columns.
    let { src, params } = this.select(table, where);
    if (options.order !== undefined) {
      const keys: (readonly [string, 'asc' | 'desc'])[] = typeof options.order === 'string' ? [[options.order, 'asc']] : [...options.order];
      for (let i = keys.length - 1; i >= 0; i--) src = `(${keys[i]![1] === 'asc' ? 'xasc' : 'xdesc'} ${src} '${keys[i]![0]})`;
    }
    if (options.limit !== undefined) src = `(do (let r ${src}) (take r (min ${Math.max(0, Math.trunc(options.limit))} (count r))))`;
    const cols = options.cols ?? [];
    // `by`, `from`, `where` and the like are the query's own words in a select: such a column is picked after reading.
    if (cols.length && !cols.some((c) => QUERY_WORDS.has(c))) src = `(select {from: ${src} ${cols.map((c) => `${c}: ${c}`).join(' ')}})`;
    const rows = this.all<Row>(src, params, { table });
    if (cols.length && cols.some((c) => QUERY_WORDS.has(c))) return rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null]))) as T[];
    return rows as T[];
  }
  /** The `limit`-th smallest value of an integer column among the rows `where` admits, or the largest when there are fewer; null for none. */
  lastKey(table: string, where: Where, col: string, limit: number): number | null {
    const n = Math.trunc(limit);
    if (n < 1) return null;
    const { src, params } = this.select(table, where, [col]);
    return this.num(`(do (let k (at ${src} '${col})) (max (take (asc k) (min ${n} (count k)))))`, params);
  }
  get<T = Row>(table: string, where: Where, options: Omit<FindOptions, 'limit'> = {}): T | null {
    return this.find<T>(table, where, { ...options, limit: 1 })[0] ?? null;
  }
  count(table: string, where: Where = {}): number {
    const { src, params } = this.select(table, where);
    return Number(scalar(this.q(`(count ${src})`, params)) ?? 0);
  }
  exists(table: string, where: Where): boolean {
    return this.count(table, where) > 0;
  }

  private compileWhere(table: string, where: Where): { cond: string | null; parts: string[]; params: Params } {
    const spec = this.spec(table);
    const parts: string[] = [];
    const params: Params = {};
    // Conditions are numbered within the query: a bound name stays in the engine for good, so there are
    // as many as the widest query needs, not more with each query. A name the raw condition gives or
    // mentions is not taken, nor one whose list (bound as NAME_v, bindParam) would take it.
    const own = where.$raw as { src: string; params?: Params } | undefined;
    const taken = new Set(own ? [...Object.keys(own.params ?? {}), ...Array.from(own.src.matchAll(PARAM), (m) => m[1]!)] : []);
    let seq = 0;
    const p = (v: Param): string => {
      let name: string;
      do name = `w${seq++}`; while (taken.has(name) || taken.has(`${name}_v`));
      params[name] = v;
      return `@${name}`;
    };
    for (const [col, c] of Object.entries(where)) {
      if (col === '$raw') {
        const r = c as { op: 'raw'; src: string; params?: Params };
        Object.assign(params, r.params ?? {});
        parts.push(r.src);
        continue;
      }
      const spec_ = spec.cols.find((x) => x.name === col);
      if (!spec_) throw new Error(`no such column: ${table}.${col}`);
      // SQL compares nothing with NULL: <, >, <>, NOT IN and LIKE are false on a null. Rayforce's null
      // integer is the least value and != holds on it, so a column that may be null is guarded.
      const guard = (cond: string) => (spec_.notNull ? cond : `(and (not (nil? ${col})) ${cond})`);
      if (c === null || c === undefined) { parts.push(`(nil? ${col})`); continue; }
      if (typeof c !== 'object' || Array.isArray(c)) { parts.push(`(== ${col} ${p(c as Param)})`); continue; }
      const cond = c as Exclude<Cond, Param>;
      switch (cond.op) {
        case 'ci': parts.push(`(== (lower ${col}) ${p(cond.v.toLowerCase())})`); break;
        case 'ne': parts.push(cond.v === null ? `(not (nil? ${col}))` : guard(`(!= ${col} ${p(cond.v)})`)); break;
        case 'null': parts.push(`(nil? ${col})`); break;
        case 'notnull': parts.push(`(not (nil? ${col}))`); break;
        case 'in': parts.push(cond.v.length === 0 ? '(== 0 1)' : `(in ${col} ${p(cond.v)})`); break;
        case 'notin': parts.push(cond.v.length === 0 ? guard('(== 0 0)') : guard(`(not (in ${col} ${p(cond.v)}))`)); break;
        case 'range': parts.push(guard(`(and (> ${col} ${p(cond.after)}) (<= ${col} ${p(cond.to)}))`)); break;
        case 'gt': parts.push(guard(`(> ${col} ${p(cond.v)})`)); break;
        case 'ge': parts.push(guard(`(>= ${col} ${p(cond.v)})`)); break;
        case 'lt': parts.push(guard(`(< ${col} ${p(cond.v)})`)); break;
        case 'le': parts.push(guard(`(<= ${col} ${p(cond.v)})`)); break;
        case 'like': parts.push(guard(`(like ${col} ${p(likePattern(cond.v))})`)); break;
        case 'raw': throw new Error('a raw condition goes under the key $raw');
      }
    }
    const cond = parts.length === 0 ? null : parts.length === 1 ? parts[0]! : `(and ${parts.join(' ')})`;
    return { cond, parts, params };
  }

  // ---------- what was read, kept while it holds ----------

  /**
   * What `make` reads from `tables`, kept under `key` until one of them changes: every query scans its table and
   * holds the process while it does, so what is asked for each of many items is read for all of them once. The value
   * is shared by those who ask: they never change it. A change in a transaction still running counts, and so does its
   * undoing; a change to the history by day counts once committed, when queries see it.
   */
  memo<T>(key: string, tables: readonly string[], make: () => T): T {
    const at = tables.map((t) => this.version(t)).join(' ');
    const kept = this.memos.get(key);
    if (kept && kept.at === at) return kept.value as T;
    const value = make();
    this.memos.set(key, { at, value });
    return value;
  }

  /** How often a table changed since the database was opened: the same number, the same rows. */
  version(table: string): number {
    return this.versions.get(this.spec(table).name) ?? 0;
  }

  /** The highest key the history was seen with (0: none). */
  get newestEvent(): number {
    return this.newest;
  }

  /**
   * How often rows of the history that were there changed or went (a new row is none): while it is the same, what
   * was read of the history up to a key still holds, and only the rows after that key are to be read.
   */
  get historyRewrites(): number {
    return this.rewrites;
  }

  /** The history's rows of these types after key `seq`, in order. The key goes first: it leaves the last days to read. */
  historyAfter<T = Row>(seq: number, types: string[], cols: string[]): T[] {
    const spec = this.spec(this.history!), key = spec.key[0]!, proj = (cs: string[]) => cs.map((c) => `${c}: ${c}`).join(' ');
    const src = seq > 0
      ? `(select {from: (select {from: $${spec.name} where: (> ${key} @seq) ${proj(spec.cols.map((c) => c.name))}}) where: (in type @types) ${proj(cols)}})`
      : `(select {from: $${spec.name} where: (in type @types) ${proj(cols)}})`;
    return this.all<T>(`(xasc ${src} '${key})`, seq > 0 ? { seq, types } : { types }, { table: spec.name });
  }

  /** Rows put (none: rows deleted, or a table replaced): what was kept of the table no longer holds. */
  private changed(spec: TableSpec, put: Row[] | null): void {
    this.versions.set(spec.name, (this.versions.get(spec.name) ?? 0) + 1);
    if (spec.name !== this.history) return;
    const key = spec.key[0]!;
    if (!put || put.some((r) => Number(r[key]) <= this.newest)) this.rewrites++;
    if (put) for (const r of put) this.newest = Math.max(this.newest, Number(r[key]));
  }

  // ---------- writing ----------

  /** Runs `fn` as one transaction: all of its writes, or none. Nested calls join the outer one. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    const result = this.txOnce(fn);
    // Every checkpointEvery transactions, a checkpoint (the hub's and the node's alike), so the AOF a
    // start applies stays short. A checkpoint that fails leaves the commit as it is, durable in the
    // AOF, and is tried again after the next transaction.
    if (this.pendingCheckpoint) {
      try { this.checkpoint(); } catch (err) { console.error(`rdb: checkpoint failed, tried again later: ${(err as Error)?.message ?? err}`); }
    }
    return result;
  }

  private txOnce<T>(fn: () => T): T {
    this.depth++;
    this.txToken = Object.freeze(Object.create(null) as object);
    this.ops = [];
    this.undo = [];
    this.deferred = [];
    this.savedCounters = new Map(this.counters);
    let committed: Op[] | null = null;
    try {
      const result = fn();
      this.commitTx();
      committed = this.deferred;
      return result;
    } catch (err) {
      for (let i = this.undo.length - 1; i >= 0; i--) {
        try { this.undo[i]!(); } catch { /* the next undo still runs */ }
      }
      if (this.savedCounters) for (const [k, v] of this.savedCounters) this.counters.set(k, v);
      throw err;
    } finally {
      this.depth--;
      this.txToken = null;
      this.ops = [];
      this.undo = [];
      this.deferred = [];
      this.savedCounters = null;
      // Committed: the history's changes reach its days now (putRows). A failure here leaves the
      // AOF ahead of the tables, which the next start applies again.
      if (committed?.length) this.replay(committed);
    }
  }

  /** Whether a transaction is running. */
  get inTransaction(): boolean {
    return this.depth > 0;
  }

  /**
   * The outer transaction running now, as an opaque token: a new one for each outer transaction (its nested writes
   * share it), null outside one. It says nothing and holds nothing; it only compares. What was written under a token
   * that is no longer the current one was committed or undone, whichever it was: a history by day shows neither while
   * the transaction runs (putRows), and an undone one gives its keys again, so neither a key nor a version tells it.
   */
  get transaction(): object | null {
    return this.txToken;
  }

  /**
   * Called with a transaction's changes once it committed: how a copy of a database (a CLI beside the
   * running node, node/kinetic.ts) hands what it did to the process that owns the database.
   */
  onCommit: ((ops: Op[]) => void) | null = null;

  /** Every row of every table: for a copy of the database elsewhere (load it table by table). */
  snapshot(): Record<string, Row[]> {
    const out: Record<string, Row[]> = {};
    for (const spec of Object.values(this.tables)) if (spec.name !== this.history && spec.name !== SEQ_TABLE.name) out[spec.name] = this.find(spec.name);
    return out;
  }

  /** Another copy's changes (onCommit), applied as one transaction of this database: rows put by key, keys deleted. */
  applyOps(ops: Op[]): void {
    this.tx(() => {
      for (const op of ops) {
        const spec = this.spec(op.t);
        for (const row of op.put ?? []) {
          // A strict table's new row gets its id here: the copy's could be one this database gave meanwhile.
          if (spec.strict && spec.autoinc) { const { [spec.autoinc]: _id, ...rest } = row; this.insert(spec.name, rest); continue; }
          const key: Where = {};
          for (const k of spec.key) key[k] = row[k];
          if (this.exists(spec.name, key)) this.update(spec.name, key, Object.fromEntries(Object.entries(row).filter(([k]) => !spec.key.includes(k))));
          else this.insert(spec.name, row);
        }
        for (const k of op.del ?? []) {
          const key: Where = {};
          spec.key.forEach((c, i) => { key[c] = k[i] as Param; });
          this.delete(spec.name, key);
        }
      }
    });
  }

  private write<T>(fn: () => T): T {
    return this.depth > 0 ? fn() : this.tx(fn);
  }

  private commitTx(): void {
    if (this.ops.length && this.onCommit) this.onCommit(this.ops.filter((o) => o.t !== SEQ_TABLE.name));
    if (this.ops.length === 0 || this.aof === null) return;
    this.aof.append(this.encoder.encode(JSON.stringify(this.ops)));
    this.aof.commit();
    if (++this.sinceCheckpoint >= this.checkpointEvery) this.pendingCheckpoint = true;
  }
  private deferred: Op[] = [];
  private pendingCheckpoint = false;
  /** A directory of the test mode, removed on close. */
  private scratch: string | null = null;
  /** The history table (`event`), partitioned by day on disk in a database with a directory; null until its first partition. */
  private eventsParted = false;
  /** Days of `event` changed since the last checkpoint: rewritten by the next one. */
  private readonly dirtyDays = new Set<number>();

  /** Inserts a row. `or: 'ignore'` skips a row whose key or unique columns are taken; `or: 'replace'` removes the rows in the way first. */
  insert(table: string, row: Row, options: { or?: 'ignore' | 'replace' } = {}): { changes: number; id: number } {
    return this.write(() => {
      const spec = this.spec(table);
      const full = this.complete(spec, row);
      const clash = this.clashes(spec, full, null);
      if (clash.length) {
        if (options.or === 'ignore') return { changes: 0, id: 0 };
        if (options.or === 'replace') this.removeRows(spec, clash);
        else throw new ConstraintError(`UNIQUE constraint failed: ${table}`);
      }
      this.putRows(spec, [full], []);
      return { changes: 1, id: spec.autoinc ? Number(full[spec.autoinc]) : 0 };
    });
  }

  /**
   * INSERT ... ON CONFLICT (key) DO UPDATE: a row whose key is taken updates that row instead,
   * with the columns `update` names (default: every column the row gives), or what `update` returns.
   */
  upsert(table: string, row: Row, update?: string[] | ((old: Row, row: Row) => Row | null)): { changes: number; id: number } {
    return this.write(() => {
      const spec = this.spec(table);
      const key: Where = {};
      for (const k of spec.key) {
        if (row[k] === undefined) return this.insert(table, row);
        key[k] = row[k];
      }
      const old = this.get(table, key);
      if (old === null) return this.insert(table, row);
      let set: Row | null;
      if (typeof update === 'function') set = update(old, row);
      else set = Object.fromEntries((update ?? Object.keys(row).filter((k) => !spec.key.includes(k))).map((k) => [k, row[k]]));
      if (set === null || Object.keys(set).length === 0) return { changes: 0, id: spec.autoinc ? Number(old[spec.autoinc]) : 0 };
      this.update(table, key, set);
      return { changes: 1, id: spec.autoinc ? Number(old[spec.autoinc]) : 0 };
    });
  }

  /** Updates the rows `where` admits with `set` (or what it returns for each row); returns how many. */
  update(table: string, where: Where, set: Row | ((row: Row) => Row | null)): number {
    return this.write(() => {
      const spec = this.spec(table);
      const rows = this.find(table, where);
      if (rows.length === 0) return 0;
      const next: Row[] = [];
      const old: Row[] = [];
      for (const r of rows) {
        const change = typeof set === 'function' ? set(r) : set;
        if (change === null) continue;
        const merged = this.check(spec, { ...r, ...change });
        old.push(r);
        next.push(merged);
      }
      if (next.length === 0) return 0;
      for (let i = 0; i < next.length; i++) {
        const clash = this.clashes(spec, next[i]!, old[i]!);
        if (clash.length) throw new ConstraintError(`UNIQUE constraint failed: ${table}`);
      }
      const keyChanged = next.some((r, i) => spec.key.some((k) => r[k] !== old[i]![k]));
      if (keyChanged) {
        this.removeRows(spec, old);
        this.putRows(spec, next, []);
      } else {
        this.putRows(spec, next, old);
      }
      return next.length;
    });
  }

  /** Deletes the rows `where` admits; returns how many. */
  delete(table: string, where: Where = {}): number {
    return this.write(() => {
      const spec = this.spec(table);
      const rows = this.find(table, where);
      if (rows.length) this.removeRows(spec, rows);
      return rows.length;
    });
  }

  /** The next value of a table's autoincrement column: one more than the largest; a strict table's is kept in rdb_seq. */
  private nextId(spec: TableSpec): number {
    const n = (this.counters.get(spec.name) ?? 0) + 1;
    this.counters.set(spec.name, n);
    if (spec.strict) this.putRows(SEQ_TABLE, [{ name: spec.name, seq: n }], this.find(SEQ_TABLE.name, { name: spec.name }));
    return n;
  }

  /** Counters as the tables and rdb_seq hold them. */
  private loadCounters(): void {
    const kept = new Map(this.tables[SEQ_TABLE.name] ? this.find<{ name: string; seq: number }>(SEQ_TABLE.name).map((r) => [r.name, r.seq]) : []);
    for (const spec of Object.values(this.tables)) if (spec.autoinc) this.counters.set(spec.name, Math.max(this.maxOf(spec.name, spec.autoinc), kept.get(spec.name) ?? 0));
  }

  /** The row with defaults filled in and its autoincrement column given. */
  private complete(spec: TableSpec, row: Row): Row {
    for (const k of Object.keys(row)) if (!spec.cols.some((c) => c.name === k)) throw new Error(`table ${spec.name} has no column named ${k}`);
    const out: Row = {};
    for (const c of spec.cols) {
      let v = row[c.name];
      if (v === undefined) v = c.default !== undefined ? c.default : null;
      out[c.name] = v;
    }
    if (spec.autoinc) {
      const v = out[spec.autoinc];
      if (v === null || v === undefined) out[spec.autoinc] = this.nextId(spec);
      else if (Number(v) > (this.counters.get(spec.name) ?? 0)) this.counters.set(spec.name, Number(v));
    }
    return this.check(spec, out);
  }

  private check(spec: TableSpec, row: Row): Row {
    for (const c of spec.cols) {
      const v = row[c.name];
      if (typeof v === 'boolean') row[c.name] = v ? 1 : 0;
      if ((row[c.name] === null || row[c.name] === undefined) && c.notNull) throw new ConstraintError(`NOT NULL constraint failed: ${spec.name}.${c.name}`);
      if (row[c.name] !== null && row[c.name] !== undefined) {
        if (c.type === 'text' && typeof row[c.name] !== 'string') row[c.name] = String(row[c.name]);
        if (c.type === 'int' && typeof row[c.name] !== 'number') {
          const n = Number(row[c.name]);
          if (!Number.isFinite(n)) throw new ConstraintError(`cannot store ${typeof row[c.name]} value in INTEGER column ${spec.name}.${c.name}`);
          row[c.name] = n;
        }
      }
    }
    return row;
  }

  /** Rows already in the table that `row` would clash with on its key or a unique rule; `self` is the row being changed. */
  private clashes(spec: TableSpec, row: Row, self: Row | null): Row[] {
    const out: Row[] = [];
    const same = (r: Row) => self !== null && spec.key.every((k) => r[k] === self[k]);
    const keyWhere: Where = {};
    for (const k of spec.key) keyWhere[k] = row[k];
    for (const r of this.find(spec.name, keyWhere)) if (!same(r)) out.push(r);
    for (const u of spec.uniques ?? []) {
      if (u.where && !u.where(row)) continue;
      const w: Where = {};
      let skip = false;
      for (const c of u.cols) {
        if (row[c] === null || row[c] === undefined) { skip = true; break; }
        w[c] = u.lower?.includes(c) ? ci(String(row[c])) : row[c];
      }
      if (skip) continue;
      for (const r of this.find(spec.name, w)) if (!same(r) && (!u.where || u.where(r)) && !out.some((o) => spec.key.every((k) => o[k] === r[k]))) out.push(r);
    }
    return out;
  }

  /**
   * Puts rows (by key) and records it; `old` are their rows before, for undo (none: they were new).
   * A change to the partitioned history waits for the transaction's commit: written in place it would
   * put on disk what a transaction not yet committed did (rewriteEvents writes days), so it is applied
   * once the AOF holds it, and dropped if the transaction is undone.
   */
  private putRows(spec: TableSpec, rows: Row[], old: Row[]): void {
    if (this.parted(spec.name)) { this.ops.push({ t: spec.name, put: rows }); this.deferred.push({ t: spec.name, put: rows }); return; }
    this.applyPut(spec, rows);
    this.ops.push({ t: spec.name, put: rows });
    if (old.length) this.undo.push(() => this.applyPut(spec, old));
    else this.undo.push(() => this.applyDel(spec, rows.map((r) => spec.key.map((k) => r[k]))));
  }

  private removeRows(spec: TableSpec, rows: Row[]): void {
    const keys = rows.map((r) => spec.key.map((k) => r[k]));
    if (this.parted(spec.name)) { this.ops.push({ t: spec.name, del: keys }); this.deferred.push({ t: spec.name, del: keys }); return; }
    this.applyDel(spec, keys);
    this.ops.push({ t: spec.name, del: keys });
    this.undo.push(() => this.applyPut(spec, rows));
  }

  private parted(table: string): boolean {
    return table === this.history && this.eventsParted;
  }

  /** Days of `event` that rows with these keys lie in, as the table holds them now: their partition, or their time's day before the first. */
  private daysOfKeys(keys: unknown[]): number[] {
    if (!keys.length) return [];
    const name = `${this.prefix}w_dkeys`;
    this.bindParam(name, keys as (number | string)[]);
    const col = this.eventsParted ? 'date' : 'ts';
    const v = this.ray.query(`(distinct (at (select {from: (select {from: ${this.t(this.history!)} where: (in seq ${name})}) d: ${col}}) 'd))`);
    const values = ArrayBuffer.isView(v) ? Array.from(v as unknown as ArrayLike<number | bigint>, Number) : [];
    return [...new Set(this.eventsParted ? values : values.map(rayDay))];
  }

  private applyPut(spec: TableSpec, rows: Row[]): void {
    if (rows.length === 0) return;
    this.changed(spec, rows);
    if (spec.name === this.history && this.dir !== null) {
      for (const r of rows) this.dirtyDays.add(rayDay(Number(r.ts)));
      if (this.eventsParted) return this.putParted(spec, rows);
    }
    const holder = `${this.prefix}w_rows`;
    this.ray.bind(holder, columnsOf(spec, rows));
    this.ray.run(`(upsert '${this.t(spec.name)} ${spec.key.length} ${holder})`);
  }

  /**
   * Rows into the partitioned history. A new row joins its day's partition (the last one or a later)
   * as Rayforce's live tail. A row whose key is there already and reads the same is left (the AOF
   * applied again over partitions a checkpoint wrote); one that differs changes the history, which is
   * done by rewriting its day (rewriteEvents).
   */
  private putParted(spec: TableSpec, rows: Row[]): void {
    const t = this.t(spec.name), key = spec.key[0]!;
    const kname = `${this.prefix}w_pkeys`;
    this.bindParam(kname, rows.map((r) => r[key] as number));
    const there = new Map<number, Row>();
    for (const r of this.all(`(select {from: ${t} where: (in ${key} ${kname}) ${spec.cols.map((c) => `${c.name}: ${c.name}`).join(' ')}})`, {}, { table: spec.name })) there.set(Number(r[key]), r);
    const changed = rows.filter((r) => there.has(Number(r[key])) && spec.cols.some((c) => (there.get(Number(r[key]))![c.name] ?? null) !== (r[c.name] ?? null)));
    const fresh = rows.filter((r) => !there.has(Number(r[key])));
    if (changed.length) this.rewriteEvents(changed, []);
    if (fresh.length) {
      const last = scalar(this.ray.query(`(max (at (select {from: ${t} d: date}) 'd))`));
      const lastDay = typeof last === 'number' ? last : -Infinity;
      const byDay = new Map<number, Row[]>();
      for (const r of fresh) {
        const day = Math.max(rayDay(Number(r.ts)), lastDay);
        (byDay.get(day) ?? byDay.set(day, []).get(day)!).push(r);
      }
      const holder = `${this.prefix}w_rows`;
      for (const day of [...byDay.keys()].sort((a, b) => a - b)) {
        this.dirtyDays.add(day);
        this.ray.bind(holder, columnsOf(spec, byDay.get(day)!));
        this.ray.run(`(insert '${t} ${dayName(day)} ${holder})`);
      }
    }
  }

  /**
   * Changes rows of the partitioned history, and removes rows by key, by writing each day they lie
   * in again, in Rayforce, then mapping the history again: Rayforce's live tail takes new rows only
   * into the history as it maps it, so a change is made on disk, never in memory. The days still in
   * memory are written with them.
   */
  private rewriteEvents(puts: Row[], dels: unknown[]): void {
    const spec = this.tables[this.history!]!, key = spec.key[0]!, t = this.t(this.history!);
    const root = this.eventsRoot(), sym = join(root, '.sym');
    const days = this.daysOfKeys([...puts.map((r) => r[key]), ...dels]);
    const v = (c: string) => `${this.prefix}w_v_${c}`, gone = `${this.prefix}w_gone`;
    // New values bound by name first: inside an update a quoted name reads the table's column.
    const holder = `${this.prefix}w_rows`;
    this.ray.bind(holder, columnsOf(spec, puts));
    for (const c of spec.cols) this.ray.run(`(set ${v(c.name)} (at ${holder} '${c.name}))`);
    this.bindParam(gone, dels.length ? (dels as number[]) : [-1]);
    const cols = spec.cols.map((c) => `${c.name}: ${c.name}`).join(' ');
    const sets = spec.cols.filter((c) => c.name !== key).map((c) => `${c.name}: (at ${v(c.name)} (find ${v(key)} ${key}))`).join(' ');
    for (const day of days) this.dirtyDays.delete(day);
    const staged: Staged[] = [];
    for (const day of days.sort((a, b) => a - b)) {
      const name = dayName(day);
      const kept = `(select {from: ${t} where: (and (== date ${name}) (not (in ${key} ${gone}))) ${cols}})`;
      const src = puts.length ? `(update {from: ${kept} where: (in ${key} ${v(key)}) ${sets}})` : kept;
      staged.push(this.stageDay(day, src, sym));
    }
    staged.push(...this.stageEvents());
    syncAll(root);
    this.publishDays(staged);
  }

  /**
   * One day of the history written from `src` beside its partition, not yet in its place: files are
   * written without a sync each, and syncAll makes every staged file durable at once before any is
   * renamed into place (publishDays).
   */
  private stageDay(day: number, src: string, sym: string): Staged {
    const root = this.eventsRoot(), name = dayName(day);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const stage = join(root, `.stage-${name}`);
    rmSync(stage, { recursive: true, force: true });
    this.ray.run(`(.db.splayed.set "${stage}/${this.history}/" ${src} "${sym}" {durable: false})`);
    return { stage, at: join(root, name), old: join(root, `.old-${name}`) };
  }

  /** Staged days into their places, then the history mapped again. */
  private publishDays(staged: Staged[]): void {
    const root = this.eventsRoot();
    for (const { stage, at, old } of staged) {
      rmSync(old, { recursive: true, force: true });
      if (existsSync(at)) renameSync(at, old);
      renameSync(stage, at);
    }
    syncDir(root);
    for (const { old } of staged) rmSync(old, { recursive: true, force: true });
    if (staged.length || this.eventsParted) {
      this.ray.run(`(set ${this.t(this.history!)} (.db.parted.get "${root}" '${this.history}))`);
      this.eventsParted = true;
    }
  }

  private applyDel(spec: TableSpec, keys: unknown[][]): void {
    if (keys.length === 0) return;
    this.changed(spec, null);
    if (this.parted(spec.name)) return this.rewriteEvents([], keys.map((k) => k[0]));
    if (spec.name === this.history && this.dir !== null) for (const d of this.daysOfKeys(keys.map((k) => k[0]))) this.dirtyDays.add(d);
    const t = this.t(spec.name);
    if (spec.key.length === 1) {
      const name = `${this.prefix}w_keys`;
      this.bindParam(name, keys.map((k) => k[0] as number | string));
      this.ray.run(`(delete {from: '${t} where: (in ${spec.key[0]} ${name})})`);
      return;
    }
    for (const k of keys) {
      const conds = spec.key.map((col, i) => {
        const name = `${this.prefix}w_k${i}`;
        this.bindParam(name, k[i] as Param);
        return `(== ${col} ${name})`;
      });
      this.ray.run(`(delete {from: '${t} where: (and ${conds.join(' ')})})`);
    }
  }

  /** Applies one committed record of the AOF. */
  private replay(ops: Op[]): void {
    for (const op of ops) {
      const spec = this.spec(op.t);
      if (op.put) {
        this.applyPut(spec, op.put);
        if (spec.autoinc) for (const r of op.put) if (Number(r[spec.autoinc]) > (this.counters.get(spec.name) ?? 0)) this.counters.set(spec.name, Number(r[spec.autoinc]));
      }
      if (op.del) this.applyDel(spec, op.del);
    }
  }

  // ---------- tables on disk ----------

  private create(spec: TableSpec): void {
    this.ray.bind(this.t(spec.name), columnsOf(spec, []));
  }

  private maxOf(table: string, col: string): number {
    const v = scalar(this.ray.query(`(max (at ${this.t(table)} '${col}))`));
    return typeof v === 'number' ? v : 0;
  }

  /** One process writes a database: it holds the lock on its LOCK file (lock.ts) while the database is open. */
  private lock(dir: string): void {
    try {
      this.held = lockFile(join(dir, 'LOCK'));
    } catch (err) {
      if (err instanceof Locked) throw new Error(`the database ${dir} is in use by another process`);
      throw err;
    }
  }
  private held: { release(): void } | null = null;

  private openDir(dir: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.lock(dir);
    const current = join(dir, 'CURRENT');
    // A new database is generation 0: its tables, empty, live in memory and its AOF holds what comes;
    // the first checkpoint writes them.
    if (!existsSync(current)) {
      mkdirSync(join(dir, 'gen-0'), { recursive: true });
      writeFileSync(join(dir, 'CURRENT.tmp'), '0\n', { mode: 0o600 });
      renameSync(join(dir, 'CURRENT.tmp'), current);
    }
    const generation = readFileSync(current, 'utf8').trim();
    this.gen = Number(generation);
    const genDir = join(dir, `gen-${this.gen}`);
    if (!Number.isSafeInteger(this.gen) || this.gen < 0 || this.gen >= Number.MAX_SAFE_INTEGER || String(this.gen) !== generation || !lstatSync(genDir, {throwIfNoEntry:false})?.isDirectory()) throw new Error("Invalid or missing database generation");
    for (const spec of Object.values(this.tables)) {
      if (spec.name === this.history) { this.openEvents(); continue; }
      const at = join(genDir, spec.name);
      if (existsSync(join(at, '.d'))) {
        this.ray.run(`(set ${this.t(spec.name)} (.db.splayed.get "${at}/" "${join(genDir, 'sym')}"))`);
        this.ensureColumns(spec);
      } else {
        this.create(spec);
      }
    }
    this.loadCounters();
    const aofDir = join(genDir, 'aof');
    // The transactions in the AOF count toward the next checkpoint, so a database that is opened and
    // closed often still checkpoints.
    this.ray.scan(aofDir, 0, (_lsn, payload) => { this.replay(JSON.parse(this.decoder.decode(payload)) as Op[]); this.sinceCheckpoint++; });
    if (this.sinceCheckpoint >= this.checkpointEvery) this.pendingCheckpoint = true;
    this.loadCounters();
    this.aof = this.ray.aof(aofDir);
    // Generations before this one are done with.
    for (const name of readdirSync(dir)) {
      const m = name.match(/^gen-(\d+)$/);
      if (m && Number(m[1]) !== this.gen) rmSync(join(dir, name), { recursive: true, force: true });
    }
  }

  /** A table saved by an older layout gets the columns this one added, empty. */
  private ensureColumns(spec: TableSpec): void {
    const t = this.t(spec.name);
    const have = this.ray.query(`(key ${t})`);
    const names = Array.isArray(have) ? (have as string[]) : [];
    const missing = spec.cols.filter((c) => !names.includes(c.name));
    const order = spec.cols.map((c) => c.name);
    if (missing.length === 0 && names.join(',') === order.join(',')) return;
    const rows = this.all(t, {}, { table: spec.name });
    this.ray.bind(t, columnsOf(spec, rows));
  }

  private eventsRoot(): string {
    return join(this.dir!, 'events');
  }

  /** Maps the history's partitions, if it has any; else the history starts in memory. */
  private openEvents(): void {
    const root = this.eventsRoot();
    this.recoverDays(root);
    const days = existsSync(root) ? readdirSync(root).filter((n) => /^\d{4}\.\d{2}\.\d{2}$/.test(n)) : [];
    if (days.length) {
      this.ray.run(`(set ${this.t(this.history!)} (.db.parted.get "${root}" '${this.history}))`);
      this.eventsParted = true;
    } else {
      this.create(this.tables[this.history!]!);
      this.eventsParted = false;
    }
  }

  /**
   * Puts the history's days back as they were before a replacement that was interrupted (publishDays),
   * before they are mapped and the AOF is applied. A day moved aside (`.old-DAY`) whose place is empty
   * goes back: it was the day in place, as of the generation's start or later, so the AOF applied over
   * it gives every committed change again. One whose place is taken is out of date and goes, as does
   * every staged day (`.stage-DAY`), complete or not: never put in place here, what it held is in the
   * AOF. Each step is a rename or a removal that can be done again, so opening interrupted here too
   * still finds the history. Only these names, for a real day, are touched: any other entry stays as
   * it is. Limits: a day an older build left aside and opened past (no recovery then, a checkpoint
   * since) comes back without what that build's AOF had changed in it; a running
   * process whose publishDays failed between its renames is not repaired until it opens again.
   */
  private recoverDays(root: string): void {
    if (!existsSync(root)) return;
    let restored = false;
    for (const name of readdirSync(root)) {
      const aside = replacedDay(name);
      if (aside?.kind === 'old' && !existsSync(join(root, aside.day))) { renameSync(join(root, name), join(root, aside.day)); restored = true; }
    }
    if (restored) syncDir(root);
    for (const name of readdirSync(root)) if (replacedDay(name)) rmSync(join(root, name), { recursive: true, force: true });
  }

  /**
   * Stages the days of the history that changed since the last checkpoint. Before its first
   * partition the whole history is in memory and every day of it is staged.
   */
  private stageEvents(): Staged[] {
    if (this.history === null) return [];
    const t = this.t(this.history!);
    let days = [...this.dirtyDays];
    if (!this.eventsParted) {
      const v = this.ray.query(`(distinct (at ${t} 'ts))`);
      days = [...new Set((ArrayBuffer.isView(v) ? Array.from(v as BigInt64Array, Number) : []).map(rayDay))];
    }
    this.dirtyDays.clear();
    const sym = join(this.eventsRoot(), '.sym');
    const cols = this.tables[this.history!]!.cols.map((c) => `${c.name}: ${c.name}`).join(' ');
    return days.sort((a, b) => a - b).map((day) => {
      const where = this.eventsParted ? `(== date ${dayName(day)})` : `(and (>= ts ${dayStartMs(day)}) (< ts ${dayStartMs(day + 1)}))`;
      return this.stageDay(day, `(select {from: ${t} where: ${where} ${cols}})`, sym);
    });
  }

  /** Writes every table into the next generation, then makes it current. */
  checkpoint(): void {
    if (this.dir === null) return;
    if (this.depth > 0) throw new Error('a checkpoint may not run inside a transaction');
    const next = this.gen + 1;
    const stage = join(this.dir, `.stage-${next}`);
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(stage, { recursive: true });
    // An empty table is not written: opening makes a table it does not find, empty. The history is
    // written by day, beside the generations. Everything is staged without a sync per file, made
    // durable at once, and only then put in place.
    const days = this.stageEvents();
    const written = Object.values(this.tables).filter((spec) => spec.name !== this.history && this.count(spec.name) > 0);
    for (const spec of written) {
      this.ray.run(`(.db.splayed.set "${join(stage, spec.name)}/" ${this.t(spec.name)} "${join(stage, 'sym')}" {durable: false})`);
    }
    syncAll(this.dir);
    this.publishDays(days);
    const genDir = join(this.dir, `gen-${next}`);
    renameSync(stage, genDir);
    syncDir(this.dir);
    // The new generation's AOF exists before CURRENT names it.
    const aof = this.ray.aof(join(genDir, 'aof'));
    aof.commit();
    const tmp = join(this.dir, 'CURRENT.tmp');
    writeFileSync(tmp, `${next}\n`);
    const fd = openSync(tmp, 'r');
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, join(this.dir, 'CURRENT'));
    syncDir(this.dir);
    this.aof?.close();
    this.aof = aof;
    rmSync(join(this.dir, `gen-${this.gen}`), { recursive: true, force: true });
    this.gen = next;
    this.sinceCheckpoint = 0;
    this.pendingCheckpoint = false;
    // Map the tables just written: memory goes back to the files.
    for (const spec of written) this.ray.run(`(set ${this.t(spec.name)} (.db.splayed.get "${join(genDir, spec.name)}/" "${join(genDir, 'sym')}"))`);
  }

  /** Checkpoints when enough has been written since the last one. Called between transactions. */
  maybeCheckpoint(): void {
    if (this.pendingCheckpoint && this.depth === 0) this.checkpoint();
  }

  /**
   * Replaces a table's rows, outside any transaction and the AOF: for importing a database whole,
   * followed by a checkpoint. The rows are checked as inserts are.
   */
  load(table: string, rows: Row[]): void {
    if (this.depth > 0) throw new Error('load may not run inside a transaction');
    const spec = this.spec(table);
    const full = rows.map((r) => this.check(spec, Object.fromEntries(spec.cols.map((c) => [c.name, r[c.name] === undefined ? (c.default ?? null) : r[c.name]]))));
    this.ray.bind(this.t(table), columnsOf(spec, full));
    this.changed(spec, null);
    this.loadCounters();
  }

  /** A copy of the database as of now in `target` (a new directory), openable as a database. */
  /** Files kept beside the tables (in memory: a map), named once and never changed: pictures people attached. */
  private readonly memFiles = new Map<string, Uint8Array>();
  private filesDir(): string { return join(this.dir!, 'files'); }
  private static readonly FILE_NAME = /^[A-Za-z0-9_-]{1,64}\.[a-z0-9]{1,8}$/;
  /**
   * Keeps a file under a name that is new (a file is never replaced): written and synced to disk before it
   * returns, so a row that names it afterwards never names a file the disk lost. Goes into backups.
   */
  putFile(name: string, bytes: Uint8Array): void {
    if (!Rdb.FILE_NAME.test(name)) throw new Error(`not a file name: ${name}`);
    if (this.dir === null) { if (this.memFiles.has(name)) throw new Error(`${name} exists`); this.memFiles.set(name, bytes.slice()); return; }
    const dir = this.filesDir(), path = join(dir, name), tmp = join(dir, `.${name}.${process.pid}.tmp`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (existsSync(path)) throw new Error(`${name} exists`);
    writeFileSync(tmp, bytes, { mode: 0o600 });
    const fd = openSync(tmp, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    const d = openSync(dir, 'r'); try { fsyncSync(d); } finally { closeSync(d); }
  }
  /** A file kept with putFile: on disk its path (to serve it as it is), in memory its bytes; null if there is none. */
  file(name: string): { path: string } | { bytes: Uint8Array } | null {
    if (!Rdb.FILE_NAME.test(name)) return null;
    if (this.dir === null) { const b = this.memFiles.get(name); return b ? { bytes: b } : null; }
    const path = join(this.filesDir(), name);
    return existsSync(path) ? { path } : null;
  }

  backup(target: string): { bytes: number; generation: number } {
    if (this.dir === null) throw new Error('a database in memory has no files to back up');
    if (existsSync(target)) throw new Error(`${target} already exists`);
    this.checkpoint();
    const partial = `${target}.partial-${process.pid}`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true, mode: 0o700 });
    try {
      cpSync(join(this.dir, `gen-${this.gen}`), join(partial, `gen-${this.gen}`), { recursive: true });
      if (existsSync(this.eventsRoot())) cpSync(this.eventsRoot(), join(partial, 'events'), { recursive: true, filter: (src) => !/\/\.(stage|old)-/.test(src) });
      if (existsSync(this.filesDir())) cpSync(this.filesDir(), join(partial, 'files'), { recursive: true, filter: (src) => !/\/\.[^/]*\.tmp$/.test(src) });
      writeFileSync(join(partial, 'CURRENT'), `${this.gen}\n`, { mode: 0o600 });
      chmodSync(partial, 0o700);
      renameSync(partial, target);
    } finally {
      rmSync(partial, { recursive: true, force: true });
    }
    const size = (p: string): number => readdirSync(p, { withFileTypes: true }).reduce((n, d) => n + (d.isDirectory() ? size(join(p, d.name)) : Bun.file(join(p, d.name)).size), 0);
    return { bytes: size(target), generation: this.gen };
  }

  [Symbol.dispose](): void {
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.aof?.close();
    this.aof = null;
    this.held?.release();
    this.held = null;
    if (this.scratch) rmSync(this.scratch, { recursive: true, force: true });
    for (const spec of Object.values(this.tables)) this.ray.run(`(set ${this.t(spec.name)} null)`);
  }
}

type Staged = { stage: string; at: string; old: string };

/** libc's syncfs, where there is one (Linux): every file of a filesystem made durable in one call. */
let syncfsFn: ((fd: number) => number) | null | undefined;
function syncfs(): ((fd: number) => number) | null {
  if (syncfsFn !== undefined) return syncfsFn;
  syncfsFn = null;
  if (process.platform === 'linux') {
    for (const name of ['libc.so.6', 'libc.so']) {
      try { const lib = dlopen(name, { syncfs: { args: ['i32'], returns: 'i32' } }); syncfsFn = (fd) => lib.symbols.syncfs(fd); break; } catch { /* the next name */ }
    }
  }
  return syncfsFn;
}

/** Makes every file under `dir` durable: one syncfs of its filesystem, or an fsync of each file and directory. */
function syncAll(dir: string): void {
  const fs = syncfs();
  if (fs) {
    const fd = openSync(dir, 'r');
    try { if (fs(fd) === 0) return; } finally { closeSync(fd); }
  }
  const walk = (p: string): void => {
    for (const d of readdirSync(p, { withFileTypes: true })) {
      const at = join(p, d.name);
      if (d.isDirectory()) walk(at);
      else if (d.isFile()) { const fd = openSync(at, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } }
    }
    syncDir(p);
  };
  walk(dir);
}

/** The first millisecond of a database day. */
const dayStartMs = (day: number): number => Date.UTC(2000, 0, 1) + day * 86_400_000;

/**
 * The day a name in the history's root is set aside or staged for, as publishDays names them
 * (`.old-DAY`, `.stage-DAY`, DAY a real date as dayName writes it); else null, for any other entry,
 * which recovery leaves alone.
 */
function replacedDay(name: string): { kind: 'old' | 'stage'; day: string } | null {
  const m = name.match(/^\.(old|stage)-((\d{4})\.(\d{2})\.(\d{2}))$/);
  if (!m) return null;
  const day = m[2]!;
  return dayName(rayDay(Date.UTC(Number(m[3]), Number(m[4]) - 1, Number(m[5])))) === day ? { kind: m[1] as 'old' | 'stage', day } : null;
}

function syncDir(dir: string): void {
  try { const fd = openSync(dir, 'r'); fsyncSync(fd); closeSync(fd); } catch { /* not every system syncs a directory */ }
}

/** SQL LIKE to Rayforce's glob: `%` is `*`, `_` is `?`; glob's own metacharacters are escaped. */
export function likePattern(sql: string): string {
  let out = '';
  for (const ch of sql) {
    if (ch === '%') out += '*';
    else if (ch === '_') out += '?';
    else if (ch === '*' || ch === '?' || ch === '[' || ch === ']' || ch === '\\') out += `\\${ch}`;
    else out += ch;
  }
  return out;
}

/** Columns for a table's rows, typed by its spec, in its column order. */
export function columnsOf(spec: TableSpec, rows: Row[]): Record<string, Column> {
  const out: Record<string, Column> = {};
  for (const c of spec.cols) out[c.name] = column(c, rows.map((r) => r[c.name]));
  return out;
}

function column(c: Col, values: unknown[]): Column {
  switch (c.type) {
    case 'int':
      return { type: 'i64', data: BigInt64Array.from(values, (v) => (v === null || v === undefined ? I64_NULL : BigInt(Math.trunc(Number(v))))) };
    case 'real':
      return { type: 'f64', data: Float64Array.from(values, (v) => (v === null || v === undefined ? NaN : Number(v))) };
    case 'text':
      return { type: 'str', data: values.map((v) => (v === null || v === undefined ? '' : String(v))) };
  }
}

/** Text columns that read '' as null. */
function nullableText(spec?: TableSpec, extra?: string[]): Set<string> {
  const out = new Set<string>(extra ?? []);
  if (spec) for (const c of spec.cols) if (c.type === 'text' && !c.notNull) out.add(c.name);
  return out;
}

/** A table's rows as objects: numbers, strings and nulls. */
export function toRows(t: Table, nulls: Set<string>): Row[] {
  const out: Row[] = Array.from({ length: t.rows }, () => ({}));
  for (const name of t.names) {
    const col = t.columns[name]!;
    for (let i = 0; i < t.rows; i++) out[i]![name] = cell(col, i, nulls.has(name));
  }
  return out;
}

function cell(col: unknown, i: number, nullText: boolean): unknown {
  if (col instanceof BigInt64Array) { const v = col[i]!; return v === I64_NULL ? null : Number(v); }
  if (col instanceof Float64Array || col instanceof Float32Array) { const v = col[i]!; return Number.isNaN(v) ? null : v; }
  if (col instanceof Int32Array || col instanceof Int16Array || col instanceof Uint8Array) return col[i];
  if (Array.isArray(col)) {
    const v = col[i];
    if (typeof v === 'string') return v === '' && nullText ? null : v;
    if (typeof v === 'bigint') return v === I64_NULL ? null : Number(v);
    return v ?? null;
  }
  return null;
}

/** An atom as a plain value: integers as numbers, nulls as null. */
export function scalar(v: Value): string | number | boolean | null {
  if (v === null) return null;
  if (typeof v === 'bigint') return v === I64_NULL ? null : Number(v);
  if (typeof v === 'number') return Number.isNaN(v) ? null : v;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (ArrayBuffer.isView(v) || Array.isArray(v)) {
    const arr = v as unknown as ArrayLike<unknown>;
    return arr.length === 0 ? null : scalar(arr[0] as Value);
  }
  return null;
}
