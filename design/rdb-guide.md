# Writing hub and node code against Rayforce (`src/shared/rdb.ts`)

The hub's and the node's database is Rayforce, in process (design/work-graph.md, Storage). Code
reads and writes through `Rdb` (`store.db`; `src/shared/rdb.ts`, with the hub's tables in
`src/hub/rdb.ts` and `src/hub/tables.ts`, the node's in `src/node/rdb.ts` and
`src/node/tables.ts`).

## The API

```ts
import {ci,ne,isNull,notNull,oneOf,noneOf,gt,ge,lt,le,like,raw,type Rdb} from './rdb';

db.get('task',{id})                                   // first row or null
db.find('task',{repo:ci(repo),number,state:oneOf(live)},{order:[['id','desc']],limit:5,cols:['id','state']})
db.count('task',{state:'open'})                       // number
db.exists('room',{name})                              // boolean
db.insert('task',row)                                 // {changes:1,id}; id is the autoincrement column (task.id, event.seq, ...)
db.insert('room',row,{or:'ignore'})                   // {changes:0} when the key or a unique rule is taken
db.insert('x',row,{or:'replace'})                     // replaces the row of the same key
db.upsert('role',row)                                 // insert, or on the same key set every column the row gives
db.upsert('room_read',row,['seq','at'])               // ... set only these
db.upsert('t',row,(old,row)=>({n:old.n+1}))           // ... set what the function computes from the old row; null: leave it
db.update('task',{id},{state:'done',ended_at:now})    // returns the number of rows changed
db.update('task',{parent:id},r=>({depth:r.depth+1}))  // per-row change; return null to leave a row
db.delete('pending_why',{repo,number})                // returns the number of rows deleted
db.tx(()=>{...})                                      // one transaction; nested calls join it; a throw undoes every write in it
```

A `where` is an object of column conditions, all of which must hold:

| Condition | where |
| --- | --- |
| equal | `{col:v}` |
| null / not null | `{col:null}` or `{col:isNull}` / `{col:notNull}` |
| not equal | `{col:ne(v)}` |
| equal, ASCII case ignored | `{col:ci(v)}` |
| one of / none of | `{col:oneOf([...])}` / `{col:noneOf([...])}` (an empty list matches nothing / everything) |
| greater, at least, less, at most | `{col:gt(v)}` `ge` `lt` `le` (one per column: for a range use `raw`) |
| pattern (`%` any run, `_` one character) | `{col:like('%/pull/%')}` (case-sensitive) |
| anything else | `{...raw('(or (== a @x) (nil? b))',{x}),col:v}` |

`order` is a column (ascending) or a list such as `[['a','desc'],['b','asc']]`; without it rows
come in insertion order. Rows come back as plain objects: integers as numbers, text as strings,
and nulls as `null`. Booleans written are stored as 1/0.

What the builder does not say, in TypeScript after reading: joins (two queries and a `Map` by
key; the tables are small except `event`, so never loop a query per row over `event`), a
condition on another table's rows (read its ids first, then `oneOf`/`noneOf`), recursion over
subtasks (a loop over `find('task',{parent:oneOf(ids)})`), computed values. Aggregates and
groups: raw Rayfall below.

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
(xdesc (select {from: $task by: {role: role} n: (count id)}) 'n)     ; groups, largest first
(select {from: $task by: {repo: repo state: state} n: (count id) c: (sum cost)})
(distinct (at $task 'repo))
(count (select {from: $task where: (in id @ids)}))
(max (at $event 'seq))                                              ; null (0Nl) on an empty table: num() gives null
(select {from: $task where: (like (lower pull_url) @p)})            ; a pattern, case ignored
(do (let r (select {...})) (take r (min 10 (count r))))             ; the first 10 (take alone repeats rows)
```

`.json.get` reads a field by a dotted path for every row; a missing field is null; integers come
back as integers, strings as strings. A JSON `true` may come back as `true` or as `1`, depending
on the other rows of the column: test a flag by truth (`!x.flag`), never with `=== true`.

## Things to know

- A null text and '' are one value (Rayforce's string null). Writing '' to a nullable text
  column reads back as null. Code that distinguishes the two must not rely on it.
- `lower` and `ci` fold ASCII only.
- Integer columns hold 64-bit integers; the hub's ids and times fit a JS number.
- The schema is fixed in tables.ts: every table and every column always exists.
- Unique rules beside the key (tables.ts `uniques`: task_live, draft_live, finding_key, ...)
  and NOT NULL are checked by `Rdb` and throw `ConstraintError`
  (`UNIQUE constraint failed: ...`, `NOT NULL constraint failed: t.c`).

## Tests

- `startHub()` gives `db` as an `Rdb`; a test sets rows up with the builder
  (`db.insert('task',{...})`, `db.update(...)`, `db.get(...)`).
- A test that makes its own database: `new Rdb()` (in memory); a fresh `Rdb` has every table,
  empty; `seed(db)` (seed.ts) adds what a new hub starts with (the lobby, the roles review and
  fix, their events), which `createHub` does.
