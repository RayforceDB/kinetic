import { createHash } from 'node:crypto';
import type { Ledger } from './ledger';
import { review } from './example';

export type Role = 'author' | 'reviewer';
export const digest = (files: unknown) => createHash('sha256').update(JSON.stringify(files)).digest('hex');

// One fixed task. No commands, source evaluation or filesystem paths from peers.
export function round(job: string, db: Ledger, attempt?: string) {
  function result(role: Role) {
    const text = db.read(job, role);
    if (text === null) return null;
    const value = JSON.parse(text);
    if (value === null) throw Error("Invalid stored result");
    return value;
  }
  function files() {
    const value = result('author');
    if (value === null) return null;
    if (!review(value, db.mask(job))) throw Error('Invalid artifact');
    return value;
  }
  function check(report: unknown) {
    const artifact = files();
    if (!artifact || report !== digest(artifact)) throw Error('Unmatched review');
  }
  function authorize(role: Role) {
    if (attempt === undefined && !db.claimed(job,role)) return; // disposable demo
    const active = db.current(job,role);
    if (!active || active !== attempt) throw Error('Stale attempt');
    if (role === 'reviewer' && !db.current(job,'author')) throw Error('Attempt history incomplete');
  }
  return {
    offer(role: Role) {
      return db.decide(false, () => {
        authorize(role);
        if (result(role) !== null) return { state: 'done' };
        if (role === 'author') return { state: "ready", job, mask: db.mask(job), role };
        const artifact = files();
        return artifact ? { state: "ready", job, mask: db.mask(job), role, files: artifact } : { state: 'waiting' };
      });
    },
    record(role: Role, message: any) {
      return db.decide(true, () => {
        authorize(role);
        if (message.job !== job || message.role !== role) throw Error('Wrong assignment');
        if (role === 'reviewer') check(message.value);
        else if (!review(message.value, db.mask(job))) throw Error('Invalid artifact');
        return { created: db.record(job, role, JSON.stringify(message.value), attempt) };
      });
    },
    status() {
      return db.decide(false, () => {
        const report = result('reviewer');
        if (report === null) {
          const artifact = files();
          db.validateReview(job);
          return { state: artifact ? "awaiting-review" : "awaiting-author" };
        }
        check(report);
        db.validateReview(job);
        return { state: 'verified', digest: report };
      });
    },
  };
}
