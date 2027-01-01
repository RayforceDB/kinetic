// The board's service worker (notify.ts registers it): it shows what the hub pushes (push.ts), even with no board
// open, as a phone's home-screen app is frozen in the background. Nothing is cached: the board is always the hub's.
// The worker's own globals, typed loosely: the board's TypeScript program is the page's (DOM), not a worker's.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sw = globalThis as any;
type Client = { url: string; focused?: boolean; visibilityState?: string; focus(): Promise<unknown>; navigate(u: string): Promise<unknown> };
type Note = { title: string; body: string; url: string; tag: string };

sw.addEventListener("install", () => { void sw.skipWaiting(); });
sw.addEventListener("activate", (e: any) => { e.waitUntil(sw.clients.claim()); });

sw.addEventListener("push", (e: any) => {
  let n: Note;
  try { n = e.data?.json() as Note; } catch { return; }
  if (!n || typeof n.title !== "string") return;
  e.waitUntil((async () => {
    await sw.registration.showNotification(n.title, { body: n.body, tag: n.tag, data: { url: n.url }, icon: "/icon-192.png", badge: "/icon-192.png" });
    // Someone looking at it right now: shown (a push must show something) and taken away at once.
    const open = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
    const looking = open.some((c: Client) => (c as Client).focused && (c as Client).visibilityState === "visible" && new URL(c.url).pathname === n.url);
    if (looking) for (const shown of (await sw.registration.getNotifications({ tag: n.tag })) as Notification[]) shown.close();
  })());
});

sw.addEventListener("notificationclick", (e: any) => {
  e.notification.close();
  const url = new URL(String(e.notification.data?.url ?? "/"), sw.location.origin).href;
  e.waitUntil((async () => {
    const open = (await sw.clients.matchAll({ type: "window", includeUncontrolled: true })) as Client[];
    const c = open.find((x) => new URL(x.url).origin === sw.location.origin);
    if (c) { await c.focus(); await c.navigate(url).catch(() => {}); return; }
    await sw.clients.openWindow(url);
  })());
});
