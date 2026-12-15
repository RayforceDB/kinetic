// Light, dark or follow the system. Stored per browser; applied as
// <html data-theme> before the first render so there is no flash.
export type Theme = "system" | "light" | "dark";
const KEY = "kinetic-theme";

export function storedTheme(): Theme {
  try {
    const t = localStorage.getItem(KEY);
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(t: Theme) {
  if (t === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", t);
  try {
    if (t === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch {
    // Storage may be unavailable; the choice then lasts for this page only.
  }
}
