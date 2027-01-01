// Builds the two web apps:
//   src/board/      -> ../board  the board, the hub's own app (embedded in kinetic-hub; same-origin bus and API)
//   src/site/       -> ../docs   the project site on GitHub Pages (public API on the hub's origin)
// Each gets index.html, app.js, style.css and img/. The board's content security
// policy comes from the hub as a header; the site carries its own in a meta tag.
// Output is generated and committed; CI fails if rebuilding changes it.
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

const root = import.meta.dir;
const font = (pkg: string, file: string) => readFile(join(root, "node_modules", pkg, "files", file));

/** The hub that serves the public API to the GitHub Pages site. */
const PUBLIC_HUB = "https://hub.rayforcedb.com";

function check(result: Awaited<ReturnType<typeof Bun.build>>, what: string) {
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw Error(`${what} build failed`);
  }
}

interface Target {
  name: string;
  src: string;
  out: string;
  /** Remote URLs the bundled script may contain, as host prefixes (React ships a few in strings). */
  scriptHosts: string[];
  /** Illustrations to copy from src/site/img (default: all of them). */
  images?: string[];
  /** Avatar images and the API base. */
  site: {
    apiBase: string;
    /** CSP connect-src sources. */
    connect: string;
    /** Writes a 404.html for static hosting. */
    notFound?: boolean;
  };
}

const AVATARS = "https://avatars.githubusercontent.com";
const siteHosts = [
  "https://avatars.githubusercontent.com/u/",
  "https://github.com/",
  "https://teneral.ai",
  "https://raw.githubusercontent.com/RayforceDB/kinetic/",
  "https://react.dev/",
  "http://www.w3.org/",
  "https://www.w3.org/",
];

const targets: Target[] = [
  {
    name: "board",
    src: join(root, "src", "board"),
    out: join(root, "..", "board"),
    scriptHosts: [...siteHosts, "https://avatars.githubusercontent.com/", "https://kinetic.rayforcedb.com"],
    // The robots of the empty states; src/hub/board-files.ts embeds exactly these.
    images: ["icon-badge", "icon-chat", "icon-container", "icon-dial", "icon-hand", "icon-journal"].flatMap((n) => [`${n}-240.webp`, `${n}-480.webp`]).concat("rooms-600.webp"),
    site: { apiBase: "/api/v1", connect: "'self'" },
  },
  {
    name: "docs",
    src: join(root, "src", "site"),
    out: join(root, "..", "docs"),
    scriptHosts: [...siteHosts, PUBLIC_HUB, "https://kinetic.rayforcedb.com/install.sh"],
    site: { apiBase: `${PUBLIC_HUB}/api/v1`, connect: PUBLIC_HUB, notFound: true },
  },
];

async function build(t: Target) {
  await mkdir(t.out, { recursive: true });
  const js = await Bun.build({
    entrypoints: [join(t.src, "main.tsx")],
    outdir: t.out,
    naming: "app.js",
    target: "browser",
    format: "iife",
    minify: true,
    sourcemap: "none",
    splitting: false,
    define: {
      "process.env.NODE_ENV": '"production"',
      KINETIC_API: JSON.stringify(t.site.apiBase),
    },
  });
  check(js, `${t.name} script`);

  const css = await Bun.build({
    entrypoints: [join(t.src, "style.css")],
    outdir: t.out,
    naming: "style.css",
    minify: true,
  });
  check(css, `${t.name} stylesheet`);
  const woff = async (pkg: string, file: string) => (await font(pkg, file)).toString("base64");
  const face = (family: string, weight: string, b64: string) =>
    `@font-face{font-family:"${family}";font-weight:${weight};font-display:swap;src:url(data:font/woff2;base64,${b64}) format("woff2")}`;
  const faces = [
    face("Orbitron", "400 900", await woff("@fontsource-variable/orbitron", "orbitron-latin-wght-normal.woff2")),
    face("Inter", "100 900", await woff("@fontsource-variable/inter", "inter-latin-wght-normal.woff2")),
    face("JetBrains Mono", "100 800", await woff("@fontsource-variable/jetbrains-mono", "jetbrains-mono-latin-wght-normal.woff2")),
  ];
  await Bun.write(join(t.out, "style.css"), (await readFile(join(t.out, "style.css"), "utf8")) + faces.join(""));

  // The board as an app (a phone's Home Screen, an installed one): its manifest, icons and service worker (sw.ts: Web Push).
  const appFiles: string[] = [];
  if (t.name === "board") {
    const sw = await Bun.build({ entrypoints: [join(t.src, "sw.ts")], outdir: t.out, naming: "sw.js", target: "browser", format: "iife", minify: true, sourcemap: "none" });
    check(sw, "board service worker");
    await copyFile(join(t.src, "manifest.webmanifest"), join(t.out, "manifest.webmanifest"));
    for (const f of ["icon-180.png", "icon-192.png", "icon-512.png"]) await copyFile(join(t.src, "icons", f), join(t.out, f));
    appFiles.push("sw.js", "manifest.webmanifest", "icon-180.png", "icon-192.png", "icon-512.png");
  }
  const csp = (html: string) => html.replaceAll("%CONNECT_SRC%", t.site.connect);
  let index = csp(await readFile(join(t.src, "index.html"), "utf8"));
  if (t.name === "board") {
    // Which board this is, from what it is made of: in the addresses of its script and style, which a browser may so keep for
    // good, and in build.json, which an open page compares with its own (fresh.ts).
    const h = createHash("sha256").update(index);
    for (const f of ["app.js", "style.css"]) h.update(await readFile(join(t.out, f)));
    const build = h.digest("hex").slice(0, 16);
    index = index.replace('"/app.js"', `"/app.js?v=${build}"`).replace('"/style.css"', `"/style.css?v=${build}"`);
    if (index.split(`?v=${build}`).length !== 3) throw Error("board/index.html does not name its script and style");
    await Bun.write(join(t.out, "build.json"), `${JSON.stringify({ build })}\n`);
    appFiles.push("build.json");
  }
  await Bun.write(join(t.out, "index.html"), index);
  const pages = ["index.html"];
  const extras: string[] = [];
  if (t.site.notFound) {
    await Bun.write(join(t.out, "404.html"), csp(await readFile(join(t.src, "404.html"), "utf8")));
    pages.push("404.html");
    // The installer is served from the site too (curl -fsSL https://kinetic.rayforcedb.com/install.sh | sh):
    // the very file raw.githubusercontent serves from main and the release uploads.
    const installer = await readFile(join(root, "..", "install.sh"));
    await Bun.write(join(t.out, "install.sh"), installer);
    extras.push("install.sh");
  }
  const images: string[] = [];
  await rm(join(t.out, "img"), { recursive: true, force: true });
  await mkdir(join(t.out, "img"), { recursive: true });
  const imgSrc = join(root, "src", "site", "img");
  for (const f of t.images ?? (await readdir(imgSrc)).sort()) {
    if (!/^[a-z0-9-]+\.webp$/.test(f)) throw Error(`unexpected image ${f}`);
    await copyFile(join(imgSrc, f), join(t.out, "img", f));
    images.push(`img/${f}`);
  }

  // Guard the strict CSP: no inline script, no inline style, no eval, no remote
  // URLs. Remote origins may appear in HTML only as the CSP's avatar host and
  // the API origin.
  const app = await readFile(join(t.out, "app.js"), "utf8");
  const style = await readFile(join(t.out, "style.css"), "utf8");
  const remote = /https?:\/\/(?!www\.w3\.org\/)/i;
  const stray = (app.match(/https?:\/\/[^\s"'`\\)<>]*/gi) ?? []).filter((u) => !t.scriptHosts.some((h) => u.startsWith(h)));
  const problems: (string | false)[] = [
    remote.test(style) && "style.css references a remote URL",
    /@import|url\((?!["']?data:)/i.test(style) && "style.css loads external resources",
    /\beval\(|new Function\(/.test(app) && "app.js uses dynamic code evaluation",
    stray.length > 0 && `app.js references unexpected remote URLs: ${stray.join(", ")}`,
  ];
  for (const page of pages) {
    const html = await readFile(join(t.out, page), "utf8");
    let checked = html.replace(new RegExp(`(img-src [^;"]*?) ${AVATARS.replace(/[.]/g, "\\.")}(?=[;"\\s])`), "$1");
    if (t.site.connect.startsWith("https://")) checked = checked.replace(`connect-src ${t.site.connect};`, "connect-src;");
    problems.push(
      /<script(?![^>]*\bsrc=)[^>]*>/i.test(html) && `${page} has an inline <script>`,
      /<style\b|\sstyle=/i.test(html) && `${page} has inline styles`,
      remote.test(checked) && `${page} references a remote URL`,
      /%[A-Z_]+%/.test(html) && `${page} has an unfilled placeholder`,
    );
  }
  const found = problems.filter(Boolean);
  if (found.length) throw Error(`${t.name}:\n${found.join("\n")}`);

  for (const f of [...pages, ...extras, ...appFiles, "app.js", "style.css", ...images]) {
    console.log(`${t.name}/${f.padEnd(20)} ${(Bun.file(join(t.out, f)).size / 1024).toFixed(1)} KiB`);
  }
}

for (const t of targets) await build(t);
