import { CString, dlopen, ptr, toArrayBuffer, JSCallback, type Pointer } from 'bun:ffi';

// RayforceDB inside the hub's process: the hub's database (src/hub/rdb.ts). Adapted from teneral's
// brain/ray.ts. A query is a function call; columns go in as typed arrays and come back as typed
// arrays, each with one copy.
//
// Sharing a process with the library means:
//   A fault in the library takes the hub down, so everything that comes from this side is checked
//   here, in TypeScript, before any call: types, lengths, names.
//   A call blocks the hub's thread while it runs. The hub's queries take micro- to milliseconds.
//   The library has one runtime for a process, and it belongs to the thread that made it.
//
// Only source text written in this repository is ever evaluated. Rayfall can end the process and
// run commands; nothing a person, an agent or GitHub wrote may reach `run` or `query` as source.
// Data goes in through `bind` (tables) and `set` (atoms), never by being pasted into source.

/** An error the database answered with: a short code (`type`, `domain`, `io`, ...) and what it said. */
export class RayError extends Error {
  constructor(readonly code: string, detail: string) {
    super(detail === '' ? `rayforce: ${code}` : `rayforce: ${code}: ${detail}`);
    this.name = 'RayError';
  }
}

// Type tags of include/rayforce.h. A vector has the positive tag, an atom of the same type the negative one.
const LIST = 0, BOOL = 1, U8 = 2, I16 = 3, I32 = 4, I64 = 5, F32 = 6, F64 = 7, DATE = 8, TIME = 9, TIMESTAMP = 10, SYM = 12, STR = 13, TIMESPAN = 16;
const TABLE = 98, DICT = 99, NULL = 126;
const PARTED_FROM = 32, PARTED_TO = 64;
const AT_VALUE = 24, AT_PARENT = 0, AT_DOMAIN = 8;
const SLICE = 0x10;

export type Cells = Uint8Array | Int16Array | Int32Array | BigInt64Array | Float32Array | Float64Array | string[] | Value[];
export interface Table {
  names: string[];
  rows: number;
  columns: Record<string, Cells>;
}
export interface Dict {
  keys: Value;
  values: Value;
}
/** 64-bit integers are `bigint`; everything narrower is a `number`. */
export type Value = null | boolean | number | bigint | string | Cells | Table | Dict;

export type Column =
  | { type: 'i64' | 'timestamp'; data: BigInt64Array }
  | { type: 'f64'; data: Float64Array }
  | { type: 'date'; data: Int32Array }
  | { type: 'bool'; data: Uint8Array }
  | { type: 'sym'; data: string[] }
  | { type: 'str'; data: string[] };

/** An atom handed over by `set`. */
export type Atom = { type: 'i64'; value: bigint } | { type: 'f64'; value: number } | { type: 'str'; value: string } | { type: 'bool'; value: boolean };

type Fixed = Exclude<Column['type'], 'sym' | 'str'>;
const FIXED: Record<Fixed, number> = { i64: I64, timestamp: TIMESTAMP, f64: F64, date: DATE, bool: BOOL };
const ARRAYS: Record<Fixed, { name: string; new (length: number): unknown }> = {
  i64: BigInt64Array, timestamp: BigInt64Array, f64: Float64Array, date: Int32Array, bool: Uint8Array,
};

/** The database counts days from 2000-01-01. */
export const EPOCH_MS = Date.UTC(2000, 0, 1);
export const DAY_MS = 86_400_000;
/** The database's day of a time in ms. */
export const rayDay = (ms: number): number => Math.floor((ms - EPOCH_MS) / DAY_MS);
/** A day as the database writes it, and names a partition: `2026.12.17`. */
export const dayName = (day: number): string => new Date(day * DAY_MS + EPOCH_MS).toISOString().slice(0, 10).replaceAll('-', '.');

/** A name that can be bound and used in source. */
export const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_ROWS = 50_000_000;

const SYMBOLS = {
  ray_runtime_create: { args: ['i32', 'ptr'], returns: 'ptr' },
  ray_runtime_destroy: { args: ['ptr'], returns: 'void' },
  ray_pool_init_total: { args: ['u32'], returns: 'i32' },
  ray_git_commit: { args: [], returns: 'ptr' },
  ray_eval_str: { args: ['ptr'], returns: 'ptr' },
  ray_release: { args: ['ptr'], returns: 'void' },
  ray_err_code: { args: ['ptr'], returns: 'ptr' },
  ray_error_msg: { args: [], returns: 'ptr' },
  ray_error_clear: { args: [], returns: 'void' },
  ray_error_free: { args: ['ptr'], returns: 'void' },
  ray_obj_type: { args: ['ptr'], returns: 'i8' },
  ray_obj_attrs: { args: ['ptr'], returns: 'u8' },
  ray_sym_domain_runtime_lut: { args: ['ptr'], returns: 'ptr' },
  ray_sym_domain_count: { args: ['ptr'], returns: 'i64' },
  ray_vec_get: { args: ['ptr', 'i64'], returns: 'ptr' },
  ray_vec_get_sym_id: { args: ['ptr', 'i64'], returns: 'i64' },
  ray_str_vec_get: { args: ['ptr', 'i64', 'ptr'], returns: 'ptr' },
  ray_str_ptr: { args: ['ptr'], returns: 'ptr' },
  ray_str_len: { args: ['ptr'], returns: 'u64' },
  ray_sym_str: { args: ['i64'], returns: 'ptr' },
  ray_sym_intern: { args: ['ptr', 'u64'], returns: 'i64' },
  ray_list_get: { args: ['ptr', 'i64'], returns: 'ptr' },
  ray_table_ncols: { args: ['ptr'], returns: 'i64' },
  ray_table_nrows: { args: ['ptr'], returns: 'i64' },
  ray_table_col_idx: { args: ['ptr', 'i64'], returns: 'ptr' },
  ray_table_col_name: { args: ['ptr', 'i64'], returns: 'i64' },
  ray_dict_keys: { args: ['ptr'], returns: 'ptr' },
  ray_dict_vals: { args: ['ptr'], returns: 'ptr' },
  ray_vec_from_raw: { args: ['i8', 'ptr', 'i64'], returns: 'ptr' },
  ray_str_vec_from_parts: { args: ['ptr', 'ptr', 'ptr', 'i64'], returns: 'ptr' },
  ray_table_new: { args: ['i64'], returns: 'ptr' },
  ray_table_add_col: { args: ['ptr', 'i64', 'ptr'], returns: 'ptr' },
  ray_env_set: { args: ['i64', 'ptr'], returns: 'i32' },
  ray_i64: { args: ['i64'], returns: 'ptr' },
  ray_f64: { args: ['f64'], returns: 'ptr' },
  ray_bool: { args: ['bool'], returns: 'ptr' },
  ray_str: { args: ['ptr', 'u64'], returns: 'ptr' },
  ray_aof_open: { args: ['ptr', 'i64', 'ptr'], returns: 'ptr' },
  ray_aof_append: { args: ['ptr', 'ptr', 'i64', 'ptr'], returns: 'i64' },
  ray_aof_commit: { args: ['ptr'], returns: 'i32' },
  ray_aof_next_lsn: { args: ['ptr'], returns: 'i64' },
  ray_aof_scan: { args: ['ptr', 'i64', 'function', 'ptr', 'ptr'], returns: 'i64' },
  ray_aof_close: { args: ['ptr'], returns: 'i32' },
} as const;

export interface RayOptions {
  /** The shared library, built from a pinned Rayforce tag. */
  library: string;
  /** Threads a query may use. */
  cores?: number;
}

/** An append-only log of opaque records with commit barriers (`ray_aof_*` in rayforce.h). */
export interface Aof {
  /** Buffers one record; returns its LSN. Durable only after `commit`. */
  append(payload: Uint8Array): number;
  /** Flush and fsync: every record appended before is durable once this returns. */
  commit(): void;
  /** The LSN the next record will get. */
  next(): number;
  close(): void;
}

export interface Ray {
  /** Evaluates source for what it does; whatever it returns is dropped. */
  run(source: string): void;
  /** Evaluates source and gives back its result, copied out of the database. */
  query(source: string): Value;
  /** The same for a result that is a table. */
  table(source: string): Table;
  /** Makes a table of these columns and binds it to `name`. */
  bind(name: string, columns: Record<string, Column>): void;
  /** Binds an atom (or null) to `name`: how a query gets its parameters. */
  set(name: string, value: Atom | null): void;
  /** Opens (creating, recovering) the AOF in `dir`. */
  aof(dir: string): Aof;
  /** Every committed record of the AOF in `dir` with lsn >= `from`, in order. */
  scan(dir: string, from: number, each: (lsn: number, payload: Uint8Array) => void): number;
  commit: string;
  build: string;
  close(): void;
}

const at = (pointer: unknown): Pointer => pointer as Pointer;
const orNull = (pointer: unknown): Pointer | null => pointer as Pointer | null;

let live = false;

function buildOf(said: Value): string {
  if (said === null || typeof said !== 'object' || !('keys' in said) || !Array.isArray(said.keys) || !Array.isArray(said.values)) return '';
  const values = said.values as unknown[];
  return (said.keys as unknown[]).map((key, i) => `${String(key)} ${String(values[i])}`).join(', ');
}

/** ray_err_t in include/rayforce.h, by value. */
const ERR_NAMES = ['ok', 'oom', 'type', 'range', 'length', 'rank', 'domain', 'nyi', 'io', 'schema', 'corrupt', 'cancel', 'parse', 'name', 'limit', 'reserved', 'version', 'fpenv', 'access'];

export function openRay(options: RayOptions): Ray {
  if (live) throw new Error('rayforce is already open in this process, and the library has one runtime for a process');
  const lib = dlopen(options.library, SYMBOLS);
  const c = lib.symbols;
  const built = new CString(at(c.ray_git_commit())).toString();
  const runtime = orNull(c.ray_runtime_create(0, null));
  if (runtime === null) {
    lib.close();
    throw new Error('rayforce could not start its runtime');
  }
  if (c.ray_pool_init_total(Math.max(1, Math.floor(options.cores ?? 2))) !== 0) {
    c.ray_runtime_destroy(runtime);
    lib.close();
    throw new Error('rayforce could not start its threads');
  }
  live = true;
  let open = true;

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const encoder = new TextEncoder();
  const text = (from: Pointer, length: number): string => (length === 0 ? '' : decoder.decode(new Uint8Array(toArrayBuffer(from, 0, length)).slice()));
  const names = new Map<bigint, string>();
  const symbol = (id: bigint): string => {
    let name = names.get(id);
    if (name === undefined) {
      const held = id < 0n ? null : orNull(c.ray_sym_str(id));
      name = held === null ? '' : text(at(c.ray_str_ptr(held)), Number(c.ray_str_len(held)));
      names.set(id, name);
    }
    return name;
  };
  const ids = new Map<string, bigint>();
  const intern = (name: string): bigint => {
    let id = ids.get(name);
    if (id === undefined) {
      const bytes = encoder.encode(name);
      id = bytes.length === 0 ? 0n : BigInt(c.ray_sym_intern(bytes, bytes.length));
      if (id < 0n) throw new RayError('oom', `could not intern the symbol ${name}`);
      ids.set(name, id);
    }
    return id;
  };

  const errorOf = (value: Pointer): string | null => {
    const code = orNull(c.ray_err_code(value));
    return code === null ? null : new CString(code).toString();
  };
  const fail = (value: Pointer, code: string): never => {
    const said = orNull(c.ray_error_msg());
    const detail = said === null ? '' : new CString(said).toString();
    c.ray_error_free(value);
    c.ray_error_clear();
    throw new RayError(code, detail);
  };

  const length = (value: Pointer): number => Number(new DataView(toArrayBuffer(value, AT_VALUE, 8)).getBigInt64(0, true));
  const cells = (vec: Pointer, count: number, size: number): ArrayBuffer =>
    (count === 0 ? new ArrayBuffer(0) : toArrayBuffer(at(c.ray_vec_get(vec, 0)), 0, count * size).slice(0));
  const atom = (value: Pointer): DataView => new DataView(toArrayBuffer(value, AT_VALUE, 8));
  const lengthOut = new BigUint64Array(1);
  const pointerAt = (value: Pointer, offset: number): Pointer | null => {
    const address = new DataView(toArrayBuffer(value, offset, 8)).getBigUint64(0, true);
    return address === 0n ? null : (Number(address) as Pointer);
  };

  function symbols(vec: Pointer, count: number): string[] {
    const out = new Array<string>(count);
    if (count === 0) return out;
    const owner = (c.ray_obj_attrs(vec) & SLICE) !== 0 ? pointerAt(vec, AT_PARENT) : vec;
    const domain = owner === null ? null : pointerAt(owner, AT_DOMAIN);
    const list = domain === null ? null : orNull(c.ray_sym_domain_runtime_lut(domain));
    const idOf = list === null ? null : new BigInt64Array(toArrayBuffer(list, 0, Number(c.ray_sym_domain_count(domain!)) * 8));
    for (let i = 0; i < count; i++) {
      const position = BigInt(c.ray_vec_get_sym_id(vec, i));
      const id = idOf === null ? position : position >= 0n && position < BigInt(idOf.length) ? idOf[Number(position)]! : -1n;
      out[i] = symbol(id);
    }
    return out;
  }

  function read(value: Pointer): Value {
    const type = c.ray_obj_type(value);
    if (type === NULL) return null;
    if (type < 0) {
      switch (-type) {
        case BOOL: return atom(value).getUint8(0) !== 0;
        case U8: return atom(value).getUint8(0);
        case I16: return atom(value).getInt16(0, true);
        case I32: case DATE: case TIME: return atom(value).getInt32(0, true);
        case I64: case TIMESTAMP: case TIMESPAN: return atom(value).getBigInt64(0, true);
        case F64: case F32: return atom(value).getFloat64(0, true);
        case SYM: return symbol(atom(value).getBigInt64(0, true));
        case STR: return text(at(c.ray_str_ptr(value)), Number(c.ray_str_len(value)));
        default: throw new RayError('type', `an atom of type ${type} cannot be read here`);
      }
    }
    if (type === TABLE) {
      const rows = Number(c.ray_table_nrows(value));
      const table: Table = { names: [], rows, columns: {} };
      for (let i = 0n, n = c.ray_table_ncols(value); i < n; i++) {
        const name = symbol(BigInt(c.ray_table_col_name(value, i)));
        const column = orNull(c.ray_table_col_idx(value, i));
        if (column === null) throw new RayError('type', `the column ${name} could not be read`);
        const problem = errorOf(column);
        if (problem !== null) fail(column, problem);
        table.names.push(name);
        table.columns[name] = read(column) as Cells;
      }
      return table;
    }
    if (type === DICT) return { keys: read(at(c.ray_dict_keys(value))), values: read(at(c.ray_dict_vals(value))) };
    const count = length(value);
    switch (type) {
      case BOOL: case U8: return new Uint8Array(cells(value, count, 1));
      case I16: return new Int16Array(cells(value, count, 2));
      case I32: case DATE: case TIME: return new Int32Array(cells(value, count, 4));
      case I64: case TIMESTAMP: case TIMESPAN: return new BigInt64Array(cells(value, count, 8));
      case F32: return new Float32Array(cells(value, count, 4));
      case F64: return new Float64Array(cells(value, count, 8));
      case SYM: return symbols(value, count);
      case STR: {
        const out = new Array<string>(count);
        for (let i = 0; i < count; i++) {
          const cell = orNull(c.ray_str_vec_get(value, i, lengthOut));
          out[i] = cell === null ? '' : text(cell, Number(lengthOut[0]));
        }
        return out;
      }
      case LIST: {
        const out = new Array<Value>(count);
        for (let i = 0; i < count; i++) out[i] = read(at(c.ray_list_get(value, i)));
        return out;
      }
      default:
        if (type >= PARTED_FROM && type <= PARTED_TO) {
          throw new RayError('type', 'a column of a partitioned table cannot be read as it lies on disk; select the columns');
        }
        throw new RayError('type', `a value of type ${type} cannot be read here`);
    }
  }

  function evaluate<T>(source: string, use: (value: Pointer) => T): T {
    if (!open) throw new Error('rayforce was closed');
    if (source.includes('\0')) throw new Error('source may not hold a NUL character');
    const value = orNull(c.ray_eval_str(encoder.encode(`${source}\0`)));
    if (value === null) throw new RayError('null', 'the database returned no value');
    const problem = errorOf(value);
    if (problem !== null) fail(value, problem);
    try {
      return use(value);
    } finally {
      c.ray_release(value);
    }
  }

  function vector(name: string, column: Column, rows: number): Pointer {
    let made: Pointer | null;
    if (column.type === 'sym' || column.type === 'str') {
      if (!Array.isArray(column.data) || column.data.some((cell) => typeof cell !== 'string')) throw new Error(`column ${name}: every cell must be a string`);
    } else if (!(column.data instanceof ARRAYS[column.type])) {
      throw new Error(`column ${name}: a ${column.type} column is handed over as a ${ARRAYS[column.type].name}`);
    }
    if (column.type === 'sym') {
      const cellIds = BigInt64Array.from(column.data, (cell) => intern(cell.includes('\0') ? cell.replaceAll('\0', '\uFFFD') : cell));
      made = orNull(c.ray_vec_from_raw(SYM, rows === 0 ? null : cellIds, rows));
    } else if (column.type === 'str') {
      const parts = column.data.map((cell) => encoder.encode(cell));
      const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0) + 1);
      const starts = new BigUint64Array(rows);
      const lengths = new Uint32Array(rows);
      const base = BigInt(ptr(all));
      let filled = 0;
      parts.forEach((part, i) => {
        all.set(part, filled);
        starts[i] = base + BigInt(filled);
        lengths[i] = part.length;
        filled += part.length;
      });
      made = orNull(c.ray_str_vec_from_parts(rows === 0 ? null : starts, rows === 0 ? null : lengths, null, rows));
    } else {
      made = orNull(c.ray_vec_from_raw(FIXED[column.type], rows === 0 ? null : column.data, rows));
    }
    if (made === null) throw new RayError('oom', `column ${name} could not be made`);
    const problem = errorOf(made);
    if (problem !== null) fail(made, problem);
    return made;
  }

  let build = '';
  try { build = buildOf(evaluate('(.sys.build)', read)); } catch { /* a build that does not say */ }

  const errOut = new Int32Array(1);
  const errName = (code: number) => ERR_NAMES[code] ?? `error ${code}`;

  return {
    commit: built,
    build,
    run(source) {
      evaluate(source, () => undefined);
    },
    query(source) {
      return evaluate(source, read);
    },
    table(source) {
      const result = evaluate(source, read);
      if (result === null || typeof result !== 'object' || !('rows' in result)) throw new RayError('type', 'the query did not return a table');
      return result;
    },
    bind(name, columns) {
      if (!open) throw new Error('rayforce was closed');
      if (!NAME.test(name)) throw new Error(`not a name that can be bound: ${name}`);
      const entries = Object.entries(columns);
      if (entries.length === 0) throw new Error('a table needs a column');
      const rows = entries[0]![1].data.length;
      if (rows > MAX_ROWS) throw new Error(`${rows} rows at once is more than this side ever hands over`);
      for (const [column, cellsOf] of entries) {
        if (!NAME.test(column)) throw new Error(`not a name for a column: ${column}`);
        if (cellsOf.data.length !== rows) throw new Error(`column ${column} has ${cellsOf.data.length} cells, the first one has ${rows}`);
      }
      let table = orNull(c.ray_table_new(entries.length));
      if (table === null) throw new RayError('oom', 'the table could not be made');
      for (const [column, cellsOf] of entries) {
        let made: Pointer;
        try {
          made = vector(column, cellsOf, rows);
        } catch (err) {
          c.ray_release(table);
          throw err;
        }
        table = at(c.ray_table_add_col(table, intern(column), made));
        c.ray_release(made);
        const problem = errorOf(table);
        if (problem !== null) fail(table, problem);
      }
      const status = c.ray_env_set(intern(name), table);
      c.ray_release(table);
      if (status !== 0) throw new RayError('env', `the table could not be bound to ${name}`);
    },
    set(name, value) {
      if (!open) throw new Error('rayforce was closed');
      if (!NAME.test(name)) throw new Error(`not a name that can be bound: ${name}`);
      if (value === null) {
        evaluate(`(set ${name} null)`, () => undefined);
        return;
      }
      let made: Pointer | null;
      switch (value.type) {
        case 'i64': made = orNull(c.ray_i64(value.value)); break;
        case 'f64': made = orNull(c.ray_f64(value.value)); break;
        case 'bool': made = orNull(c.ray_bool(value.value)); break;
        case 'str': {
          const bytes = encoder.encode(value.value);
          made = orNull(c.ray_str(bytes.length === 0 ? null : bytes, bytes.length));
          break;
        }
      }
      if (made === null) throw new RayError('oom', `the value for ${name} could not be made`);
      const problem = errorOf(made);
      if (problem !== null) fail(made, problem);
      const status = c.ray_env_set(intern(name), made);
      c.ray_release(made);
      if (status !== 0) throw new RayError('env', `the value could not be bound to ${name}`);
    },
    aof(dir) {
      const handle = orNull(c.ray_aof_open(encoder.encode(`${dir}\0`), 0, errOut));
      if (handle === null) throw new RayError(errName(errOut[0]!), `the log at ${dir} could not be opened`);
      let closed = false;
      return {
        append(payload) {
          if (closed) throw new Error('the log was closed');
          const lsn = Number(c.ray_aof_append(handle, payload.length === 0 ? new Uint8Array(1) : payload, payload.length, errOut));
          if (lsn < 0) throw new RayError(errName(errOut[0]!), 'a record could not be appended to the log');
          return lsn;
        },
        commit() {
          if (closed) throw new Error('the log was closed');
          const code = c.ray_aof_commit(handle);
          if (code !== 0) throw new RayError(errName(code), 'the log could not be committed');
        },
        next: () => Number(c.ray_aof_next_lsn(handle)),
        close() {
          if (closed) return;
          closed = true;
          const code = c.ray_aof_close(handle);
          if (code !== 0) throw new RayError(errName(code), 'the log could not be closed');
        },
      };
    },
    scan(dir, from, each) {
      let failure: unknown = null;
      const callback = new JSCallback((lsn: bigint | number, payload: Pointer | null, len: bigint | number) => {
        try {
          const n = Number(len);
          each(Number(lsn), n === 0 || payload === null ? new Uint8Array(0) : new Uint8Array(toArrayBuffer(payload, 0, n)).slice());
          return true;
        } catch (err) {
          failure = err;
          return false;
        }
      }, { args: ['i64', 'ptr', 'i64', 'ptr'], returns: 'bool' });
      try {
        const n = Number(c.ray_aof_scan(encoder.encode(`${dir}\0`), from, callback.ptr, null, errOut));
        if (failure !== null) throw failure;
        if (n < 0) throw new RayError(errName(errOut[0]!), `the log at ${dir} could not be read`);
        return n;
      } finally {
        callback.close();
      }
    },
    close() {
      if (!open) return;
      open = false;
      live = false;
      c.ray_runtime_destroy(runtime);
      lib.close();
    },
  };
}
