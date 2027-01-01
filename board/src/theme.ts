// Dark or light: what the person chose here, else what their system has. The choice is an attribute of the page (style.css).
const KEY = "kinetic.board.theme";
type Theme = "dark" | "light";
const system = matchMedia("(prefers-color-scheme: light)");
const chosen = (): Theme | null => { const t = localStorage.getItem(KEY); return t === "dark" || t === "light" ? t : null; };
const heard = new Set<() => void>();
export const theme = (): Theme => chosen() ?? (system.matches ? "light" : "dark");
/** Puts the theme on the page, and on the browser's bars around it. */
export function applyTheme() {
  document.documentElement.dataset.theme = theme();
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme() === "dark" ? "#141518" : "#f4f4f2");
  for (const l of heard) l();
}
export function setTheme(t: Theme) { try { localStorage.setItem(KEY, t); } catch { /* private mode */ } applyTheme(); }
export const watchTheme = (l: () => void) => { heard.add(l); return () => void heard.delete(l); };
system.addEventListener("change", applyTheme);
addEventListener("storage", (e) => { if (e.key === KEY) applyTheme(); });
