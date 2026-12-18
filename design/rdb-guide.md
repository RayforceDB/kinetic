# Writing hub code against Rayforce (`src/hub/rdb.ts`)

The hub's database is Rayforce, in process (design/work-graph.md, Storage). There is no SQL.
Code reads and writes through `Rdb` (`store.db`; `src/shared/rdb.ts`, with the hub's tables in
`src/hub/rdb.ts` and `src/hub/tables.ts`, the same names and columns as the SQLite hub's schema 31;
the node's in `src/node/rdb.ts` and `src/node/tables.ts`).

## The API

```ts
import {ci,ne,isNull,notNull,oneOf,noneOf,gt,ge,lt,le,like,raw,type Rdb} from './rdb';

db.get('task',{id})                                   // first row or null
db.find('task',{repo:ci(repo),number,state:oneOf(live)},{order:[['id','desc']],limit:5,cols:['id','state']})
db.count('task',{state:'open'})                       // number
db.exists('room',{name})                              // boolean
db.insert('task',row)                                 // {changes:1,id}; id is the autoincrement column (task.id, event.seq, ...)
db.insert('room',row,{or:'ignore'})                   // INSERT OR IGNORE: {changes:0} when the key or a unique rule is taken
db.insert('x',row,{or:'replace'})                     // INSERT OR REPLACE
db.upsert('role',row)                                 // ON CONFLICT(key) DO UPDATE SET <every column the row gives>
db.upsert('room_read',row,['seq','at'])               // ... DO UPDATE SET only these
db.upsert('t',row,(old,row)=>({n:old.n+1}))           // ... DO UPDATE SET computed from the old row; null: DO NOTHING
db.update('task',{id},{state:'done',ended_at:now})    // returns the number of rows changed (SQLite's .changes)
db.update('task',{parent:id},r=>({depth:r.depth+1}))  // per-row change; return null to leave a row
db.delete('pending_why',{repo,number})                // returns the number of rows deleted
db.tx(()=>{...})                                      // one transaction; nested calls join it; a throw undoes every write in it
```

A `where` is an object of column conditions, all of which must hold (AND):

| SQL | where |
| --- | --- |
| `col=?` | `{col:v}` |
| `col IS NULL` | `{col:null}` or `{col:isNull}` |
| `col IS NOT NULL` | `{col:notNull}` |
| `col<>?` | `{col:ne(v)}` |
| `lower(col)=lower(?)` | `{col:ci(v)}` |
| `col IN (...)` / `NOT IN` | `{col:oneOf([...])}` / `{col:noneOf([...])}` (an empty list matches nothing / everything) |
| `col>?` `>=` `<` `<=` | `{col:gt(v)}` `ge` `lt` `le` (one per column: for a range use `raw`) |
| `col LIKE ?` | `{col:like('%/pull/%')}` (case-sensitive) |
| anything else | `{...raw('(or (== a @x) (nil? b))',{x}),col:v}` |

Rows come back as plain objects: integers as numbers, text as strings, and nulls as `null`,
as bun:sqlite gave them. Booleans written are stored as 1/0.

### Raw Rayfall

For aggregates, groups, JSON and anything the builder does not say:

```ts
db.all('(select {from: $task where: (== state @s) n: number})',{s:'open'},{table:'task'})
db.one(src,params,hint)      // first row or null
db.num('(count $task)')      // a scalar as a number (null for null)
db.q(src,params)             // the raw value
```

- `$task` is the table `task`; `@name` is a parameter, bound as a value. **Never put data into
  source** (no template strings with values): everything that varies is a parameter.
- Rows of `all`/`one` read '' as null for the nullable text columns of `hint.table`, and for
  the columns named in `hint.nulls`; other text columns read '' as ''.
- Useful forms (all checked):

```lisp
(select {from: $event where: (and (== type @t) (> seq @s)) s: subject b: (.json.get data "a.b")})
(sum (.json.get (at (select {from: $event where: (== type @t)}) 'data) "usage.cost"))
(xdesc (select {from: $task by: {role: role} n: (count id)}) 'n)     ; GROUP BY ... ORDER BY n DESC
(select {from: $task by: {repo: repo state: state} n: (count id) c: (sum cost)})
(distinct (at $task 'repo))
(count (select {from: $task where: (in id @ids)}))
(max (at $event 'seq))                                              ; null (0Nl) on an empty table: num() gives null
(select {from: $task where: (like (lower pull_url) @p)})            ; LIKE on lower(...)
(do (let r (select {...})) (take r (min 10 (count r))))             ; LIMIT 10 (take alone repeats rows)
```

`.json.get` reads a field by a dotted path for every row (`json_extract(data,'$.a.b')`); a
missing field is null; integers come back as integers, strings as strings. A JSON `true` may come
back as `true` or as `1`, depending on the other rows of the column: test a flag by truth (`!x.flag`),
never with `=== true`.

## Translating SQL

- **Simple statements** (one table, equality/IN/NULL/LIKE/lower conditions, ORDER BY, LIMIT):
  the builder. `ORDER BY a DESC, b` is `{order:[['a','desc'],['b','asc']]}`.
- **`RETURNING id`, `lastInsertRowid`**: `db.insert(...).id`.
- **`.changes`**: what `update`/`delete`/`insert` return.
- **`INSERT ... ON CONFLICT DO NOTHING` / `OR IGNORE`**: `insert(..,{or:'ignore'})`.
- **`ON CONFLICT (...) DO UPDATE SET a=excluded.a`**: `upsert(table,row,['a'])`. The conflict is
  always the table's key (tables.ts: `key`); if the SQL conflicted on something else, read
  first and decide. `SET n=n+1`, `SET a=coalesce(excluded.a,a)` and the like: the function form.
- **`UPDATE ... SET x=x+1` / `SET a=CASE ...`**: the function form of `update`.
- **`EXISTS (SELECT ...)`**: `db.exists(...)`. **`NOT EXISTS`/`IN (SELECT ...)`** in a condition:
  run the inner query first (`find(...,{cols:['id']}).map(r=>r.id)`) and use `oneOf`/`noneOf`.
- **JOIN**: two queries joined in TypeScript (a `Map` by key), or a raw query per table. The
  tables are small except `event`; never loop a query per row over `event`.
- **`GROUP BY`, `count`, `sum`, `max`**: raw Rayfall (`by:`), or the builder plus TypeScript when
  the rows are few.
- **`coalesce`, `CASE`, `ifnull`, `substr`, `||`**: TypeScript, after reading.
- **`WITH RECURSIVE`** (subtasks): loop in TypeScript over `find('task',{parent:oneOf(ids)})`.
- **`json_each`**: parse in TypeScript.
- **SQL built from pieces** (`${live}`, optional `AND`s): build the `where` object the same way.
- **`db.transaction(fn)()` / `.immediate()`**: `db.tx(fn)`.
- **`sqlite_schema`, `PRAGMA table_info`, `user_version`**: the schema is fixed in tables.ts;
  such checks go away (keep behaviour: a table always exists, every column always exists).
- **`bun:sqlite` types** (`Database`, `Statement`): `Rdb` from `./rdb`. Prepared statements
  disappear: call the builder where the statement was run.

## Things that differ from SQLite

- A null text and '' are one value (Rayforce's string null). Writing '' to a nullable text
  column reads back as null. Code that distinguishes the two must not rely on it.
- `lower` folds ASCII the same way SQLite's does.
- Integer columns hold 64-bit integers; the hub's ids and times fit a JS number.
- Row order without `order` is insertion order (as SQLite's rowid order for these tables).
  Where the SQL said `ORDER BY`, say `order`.
- Unique rules beside the key (tables.ts `uniques`: task_live, draft_live, finding_key, ...)
  and NOT NULL are checked by `Rdb` and throw `ConstraintError` with SQLite's message text
  (`UNIQUE constraint failed: ...`, `NOT NULL constraint failed: t.c`).

## Tests

- `startHub()` gives `db` as an `Rdb`; a test that set rows up with SQL uses the builder
  (`db.insert('task',{...})`, `db.update(...)`, `db.get(...)`).
- A test that makes its own database: `new Rdb()` (memory) instead of `new Database(':memory:')`
  plus `migrate(db)`; a fresh `Rdb` has every table, empty; `seed(db)` (seed.ts) adds what a new
  hub starts with (the lobby, the roles review and fix, their events), which `createHub` does.
- Tests of the SQLite schema's own migrations (`migrations`, `userVersion`, `schemaVersion` from
  schema.ts on a `bun:sqlite` Database) stay as they are: schema.ts is kept for importing an
  existing SQLite hub.
