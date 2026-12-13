import { Database } from 'bun:sqlite';

type Role = 'author' | 'reviewer';

export class Ledger {
  private readonly db: Database;

  constructor(path: string, readonly = false) {
    this.db = new Database(path, readonly ? { readonly: true } : { create: true });
    try {
      this.db.run('PRAGMA busy_timeout = 5000');
      if (readonly) return;
      this.db.run('CREATE TABLE IF NOT EXISTS tls_refusals(attempt TEXT PRIMARY KEY, receipt TEXT NOT NULL)');
      this.db.run('CREATE TABLE IF NOT EXISTS tls_nodes(attempt TEXT PRIMARY KEY, fingerprint TEXT NOT NULL)');
      this.db.run(`CREATE TABLE IF NOT EXISTS inputs(job TEXT PRIMARY KEY, mask TEXT NOT NULL)`);
      this.db.run(`CREATE TABLE IF NOT EXISTS bindings (job TEXT PRIMARY KEY, producer TEXT NOT NULL, review TEXT)`);
      this.db.run('CREATE TABLE IF NOT EXISTS heads(job TEXT, role TEXT, id TEXT NOT NULL, input TEXT, PRIMARY KEY(job,role))');
      this.db.run(`CREATE TABLE IF NOT EXISTS attempts (seq INTEGER PRIMARY KEY, job TEXT NOT NULL, role TEXT NOT NULL, id TEXT UNIQUE NOT NULL, predecessor TEXT UNIQUE)`);
      this.db.run(`CREATE INDEX IF NOT EXISTS attempts_role ON attempts(job,role,seq)`);
      this.db.run(`CREATE TABLE IF NOT EXISTS capacity (id INTEGER PRIMARY KEY CHECK(id=1), slots INTEGER NOT NULL CHECK(slots BETWEEN 0 AND 64))`);
      this.db.run('CREATE TABLE IF NOT EXISTS claims (job TEXT NOT NULL, role TEXT NOT NULL, admitted TEXT, PRIMARY KEY(job, role))');
      if (!this.hasPinColumn()) this.db.transaction(() => {
        if (!this.hasPinColumn()) this.db.run('ALTER TABLE claims ADD COLUMN admitted TEXT');
      }).immediate();
      this.db.run(`
        CREATE TABLE IF NOT EXISTS ledger (
          job TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('author', 'reviewer')),
          payload TEXT NOT NULL,
          PRIMARY KEY (job, role)
        )
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  // Read the result and reserve the missing role in one transaction. A claim
  // survives the launcher: absence of a result is not permission to retry.
  decide<T>(write: boolean, fn: () => T): T {
    const tx = this.db.transaction(fn);
    return write ? tx.immediate() : tx.deferred();
  }

  private hasPinColumn() {
    return !!this.db.query("SELECT 1 FROM pragma_table_info('claims') WHERE name='admitted'").get();
  }

  mask(job: string): string {
    const row = this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inputs'").get()
      ? this.db.query<{mask:string},[string]>('SELECT mask FROM inputs WHERE job=?').get(job) : null;
    if (this.claimed(job,'author')) {
      const pin = this.hasPinColumn() ? this.db.query<{admitted:string|null},[string]>(
        "SELECT admitted FROM claims WHERE job=? AND role='author'"
      ).get(job)?.admitted : null;
      // Pre-mask jobs had no input row. Never infer a variable mask for them.
      if (pin == null ? row && row.mask !== 'ff' : row?.mask !== pin) throw Error('Input pin mismatch');
    }
    return row?.mask ?? 'ff';
  }

  bind(job: string, mask: string) {
    if (!this.db.inTransaction) throw Error('Binding requires transaction');
    if (!this.claimed(job,'author') && this.read(job,'author') === null) {
      this.db.run('INSERT OR IGNORE INTO inputs VALUES(?,?)',job,mask);
    }
    if (this.mask(job) !== mask) throw new InputConflict(job,mask);
  }

  claimed(job: string, role: Role): boolean {
    // Read-only status also works on ledgers created before claims existed.
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='claims'").get()) return false;
    return !!this.db.query('SELECT 1 FROM claims WHERE job=? AND role=?').get(job, role);
  }

  setLimit(limit: number) {
    if (!Number.isInteger(limit) || limit < 0 || limit > 64) throw Error('Invalid slot limit');
    this.db.run('INSERT OR REPLACE INTO capacity VALUES (1, ?)', limit);
  }

  capacity() {
    const row = this.db.query<{slots:number}, []>('SELECT slots FROM capacity WHERE id=1').get();
    const {used} = this.db.query<{used:number}, []>(`
      SELECT count(*) AS used FROM claims c WHERE NOT EXISTS
        (SELECT 1 FROM ledger l WHERE l.job=c.job AND l.role=c.role)
    `).get()!;
    return {limit: row?.slots ?? 8, used};
  }

  // The result and the review reservation independently pin the producing attempt.
  // Never infer that identity from equal output or the latest attempt alone.
  private authorBinding(job: string, reserved: boolean): string {
    const id = this.current(job,'author');
    const pin = this.db.query<{producer:string,review:string|null},[string]>(
      'SELECT producer,review FROM bindings WHERE job=?'
    ).get(job);
    if (!id || !pin || pin.producer !== id || pin.review !== (reserved ? id : null) ||
        this.read(job,'author') === null) throw Error('Author binding mismatch');
    return id;
  }

  validateReview(job: string) {
    if (this.claimed(job,'reviewer')) {
      if (!this.current(job,'reviewer')) throw Error('Attempt history incomplete');
    } else if (this.claimed(job,'author') && this.read(job,'author') !== null) {
      this.authorBinding(job,false);
    }
  }

  current(job: string, role: Role): string | null {
    this.mask(job);
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'").get()) return null;
    const rows = this.db.query<{id:string, predecessor:string|null},[string,Role]>(
      'SELECT id, predecessor FROM attempts WHERE job=? AND role=? ORDER BY seq'
    ).all(job, role);
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='heads'").get()) return null;
    const head = this.db.query<{id:string,input:string|null},[string,Role]>(
      'SELECT id,input FROM heads WHERE job=? AND role=?'
    ).get(job,role);
    if (!head && !rows.length) return null;
    if (!head || !this.claimed(job,role) || head.id !== rows.at(-1)?.id ||
        rows.some((r,i)=>r.predecessor !== (rows[i-1]?.id ?? null))) throw Error('Attempt history incomplete');
    if (role === 'reviewer' && head.input !== this.read(job,'author')) throw Error('Review input changed');
    if (role === "reviewer") this.authorBinding(job,true);
    return head.id;
  }

  private append(job: string, role: Role, predecessor: string | null) {
    const id = crypto.randomUUID();
    this.db.run('INSERT INTO attempts(job,role,id,predecessor) VALUES(?,?,?,?)', job, role, id, predecessor);
    if (predecessor === null) {
      const input = role === 'reviewer' ? this.read(job,'author') : null;
      this.db.run('INSERT INTO heads VALUES(?,?,?,?)',job,role,id,input);
    } else {
      this.db.run('UPDATE heads SET id=? WHERE job=? AND role=?',id,job,role);
    }
    return id;
  }

  replaceStopped(job: string, role: Role, stopped: string) {
    if (!this.db.inTransaction || !this.claimed(job,role) || this.read(job,role) !== null ||
        this.current(job,role) !== stopped) throw Error('Not the current outstanding attempt');
    const {used,limit} = this.capacity();
    if (used > limit) throw Error('Capacity paused or reduced');
    return this.append(job,role,stopped);
  }

  refusal(attempt:string){
    const row=this.db.query('SELECT receipt FROM tls_refusals WHERE attempt=?').get(attempt) as {receipt:string}|null;
    return row?.receipt;
  }

  storeRefusal(attempt:string, receipt:string){
    if(!this.db.inTransaction)throw Error('Transaction required');
    this.db.run('INSERT OR IGNORE INTO tls_refusals VALUES(?,?)',attempt,receipt);
    if(this.refusal(attempt)!==receipt)throw Error('Conflicting refusal');
  }

  pinNode(attempt:string, fingerprint:string){
    if(!this.db.inTransaction || !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}\/[a-f0-9]{64}$/.test(fingerprint))throw Error('Invalid node pin');
    this.db.run('INSERT INTO tls_nodes VALUES(?,?)',attempt,fingerprint);
  }

  nodePin(attempt:string){
    const row=this.db.query('SELECT fingerprint FROM tls_nodes WHERE attempt=?').get(attempt) as {fingerprint:string}|null;
    if(!row||!/^([A-F0-9]{2}:){31}[A-F0-9]{2}\/[a-f0-9]{64}$/.test(row.fingerprint))throw Error('Missing node pin');
    return row.fingerprint;
  }

  claim(job: string, role: Role): string | false {
    if (!this.db.inTransaction) throw Error("Claim requires transaction");
    const {used,limit} = this.capacity();
    if (used >= limit) return false;
    if (role === "reviewer") {
      const producer = this.authorBinding(job,false);
      this.db.run("UPDATE bindings SET review=? WHERE job=?",producer,job);
    }
    const mask = this.mask(job);
    if (role === 'author') this.db.run('INSERT OR IGNORE INTO inputs VALUES(?,?)',job,mask);
    this.db.run('INSERT INTO claims(job,role,admitted) VALUES(?,?,?)',job,role,mask);
    return this.append(job,role,null);
  }

  close(): void {
    this.db.close();
  }

  record(job: string, role: Role, payload: string, attempt?: string): boolean {
    return this.decide(true, () => {
      if (this.claimed(job,role) || attempt !== undefined) {
        if (!attempt || this.current(job,role) !== attempt) throw Error("Stale attempt");
      }
      if(attempt && this.refusal(attempt)!==undefined)throw Error('Attempt refused');
      const { changes } = this.db.query(`
        INSERT INTO ledger (job, role, payload) VALUES (?, ?, ?)
        ON CONFLICT (job, role) DO NOTHING
      `).run(job, role, payload);

      if (changes === 1) {
        if (role === "author" && attempt) {
          this.db.run("INSERT INTO bindings(job,producer) VALUES(?,?)",job,attempt);
        }
        return true;
      }
      // Records are immutable, so the winning insert is safe to read here.
      if (this.read(job, role) === payload) return false;
      throw new Error(`Ledger conflict for job ${job}, role ${role}`);
    });
  }

  read(job: string, role: Role): string | null {
    const row = this.db.query<{ payload: string }, [string, Role]>(
      'SELECT payload FROM ledger WHERE job = ? AND role = ?',
    ).get(job, role);
    return row?.payload ?? null;
  }
}

export class InputConflict extends Error {
  constructor(readonly job: string, readonly requested: string) {
    super('Job input mismatch');
  }
}

export async function machine(run: () => Promise<unknown>) {
  try { console.log(JSON.stringify(await run())); }
  catch (error) {
    if (!(error instanceof InputConflict)) throw error;
    console.log(JSON.stringify({state:'input-conflict',job:error.job,requested:error.requested,nodes:[]}));
    process.exitCode = 2;
  }
}
