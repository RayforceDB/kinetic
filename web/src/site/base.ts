// Where the public API lives. The build defines KINETIC_API: "/api/v1" when a
// hub serves the site itself, the hub's full API URL for the GitHub Pages copy.
declare const KINETIC_API: string | undefined;

export const API_BASE: string = typeof KINETIC_API === "string" ? KINETIC_API : "/api/v1";

/** "/stats" -> the full URL of that API endpoint. */
export const apiUrl = (path: string): string => `${API_BASE}${path}`;

export const REPO_URL = "https://github.com/RayforceDB/kinetic";
export const HUB_DOCS_URL = "https://github.com/RayforceDB/kinetic/blob/main/HUB.md";
export const APP_URL = "https://github.com/apps/kinetic-by-rayforce";
export const INSTALL = "curl -fsSL https://raw.githubusercontent.com/RayforceDB/kinetic/main/install.sh | sh";

// The live board: the public hub's own app, with every room, task and agent.
export const BOARD_URL = "https://hub.rayforcedb.com";
export const TENERAL_URL = "https://teneral.ai";
export const BRAIN_KIT_URL = "https://github.com/RayforceDB/teneral-kits/tree/main/kinetic-brain";
