export function keep(key: string, v: string | null) { try { if (v === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, v); return true; } catch { return false; } }
export function kept(key: string) { try { return sessionStorage.getItem(key); } catch { return null; } }

export function draftKey(id: number, room: string, task?: number) { return JSON.stringify([id, room, task ?? null]); }
const DRAFT = "kinetic.board.draft ";
/** What was written and not sent, by where it goes: kept for this tab over a reload and while another page is open. */
export function draftOf(where: string): { text: string; kind?: string } {
  try { const d = JSON.parse(kept(DRAFT + where) ?? ""); return typeof d?.text === "string" ? d : { text: "" }; } catch { return { text: "" }; }
}
export const keepDraft = (where: string, text: string, kind: string) => keep(DRAFT + where, text ? JSON.stringify({ text, kind }) : null);
