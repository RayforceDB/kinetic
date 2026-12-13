import { Database } from 'bun:sqlite';

type Role = 'author' | 'reviewer';

export class Ledger {
  private readonly db: Database;

  constructor(path: string, readonly = false) {
    this.db = new Database(path, readonly ? { readonly: true } : { create: true });
    try {
      this.db.run('PRAGMA busy_timeout = 5000');
      if (readonly) return;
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
