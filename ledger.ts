import { Database } from 'bun:sqlite';

type Role = 'author' | 'reviewer';

export class Ledger {
  private readonly db: Database;

  constructor(path: string, readonly = false) {
    this.db = new Database(path, readonly ? { readonly: true } : { create: true });
    try {
      this.db.run('PRAGMA busy_timeout = 5000');
      if (readonly) return;
      this.db.run(`CREATE TABLE IF NOT EXISTS capacity (id INTEGER PRIMARY KEY CHECK(id=1), slots INTEGER NOT NULL CHECK(slots BETWEEN 0 AND 64))`);
      this.db.run(`CREATE TABLE IF NOT EXISTS claims (job TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY(job, role))`);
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

  claim(job: string, role: Role): boolean {
    if (!this.db.inTransaction) throw Error("Claim requires transaction");
    const {used,limit} = this.capacity();
    if (used >= limit) return false;
    this.db.run('INSERT INTO claims(job,role) VALUES(?,?)', job, role);
    return true;
  }

  close(): void {
    this.db.close();
  }

  record(job: string, role: Role, payload: string): boolean {
    const { changes } = this.db.query(`
      INSERT INTO ledger (job, role, payload) VALUES (?, ?, ?)
      ON CONFLICT (job, role) DO NOTHING
    `).run(job, role, payload);

    if (changes === 1) return true;
    // Records are immutable, so the winning insert is safe to read here.
    if (this.read(job, role) === payload) return false;
    throw new Error(`Ledger conflict for job ${job}, role ${role}`);
  }

  read(job: string, role: Role): string | null {
    const row = this.db.query<{ payload: string }, [string, Role]>(
      'SELECT payload FROM ledger WHERE job = ? AND role = ?',
    ).get(job, role);
    return row?.payload ?? null;
  }
}
