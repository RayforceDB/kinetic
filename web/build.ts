// Builds three static bundles from the same sources:
//   src/            -> ../panel  the operator's private, read-only panel
//   src/site/       -> ../site   the public site as a hub serves it (same-origin API)
//   src/site/       -> ../docs   the public site on GitHub Pages (API on the hub's origin)
// Each gets index.html, app.js and style.css; the site bundles also get img/.
// Output is generated and committed; CI fails if rebuilding changes it.
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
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
  scriptHosts?: string[];
  /** The public site: avatar images, the API base, the display font and illustrations. */
  site?: {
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
  "https://raw.githubusercontent.com/RayforceDB/kinetic/",
  "https://react.dev/",
  "http://www.w3.org/",
  "https://www.w3.org/",
];

const targets: Target[] = [
  { name: "panel", src: join(root, "src"), out: join(root, "..", "panel") },
  {
    name: "site",
    src: join(root, "src", "site"),
    out: join(root, "..", "site"),
    scriptHosts: siteHosts,
    site: { apiBase: "/api/v1", connect: "'self'" },
  },
  {
    name: "docs",
    src: join(root, "src", "site"),
    out: join(root, "..", "docs"),
    scriptHosts: [...siteHosts, `${PUBLIC_HUB}/api/v1`],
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
      ...(t.site ? { KINETIC_API: JSON.stringify(t.site.apiBase) } : {}),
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
  const faces = [
    `@font-face{font-family:Manrope;font-weight:200 800;src:url(data:font/woff2;base64,${(await font("@fontsource-variable/manrope", "manrope-latin-wght-normal.woff2")).toString("base64")})}`,
  ];
  if (t.site) {
    for (const style of ["normal", "italic"])
      faces.push(
        `@font-face{font-family:"Instrument Serif";font-weight:400;font-style:${style};font-display:swap;src:url(data:font/woff2;base64,${(await font("@fontsource/instrument-serif", `instrument-serif-latin-400-${style}.woff2`)).toString("base64")})}`,
      );
  }
  await Bun.write(join(t.out, "style.css"), (await readFile(join(t.out, "style.css"), "utf8")) + faces.join(""));

  const csp = (html: string) => (t.site ? html.replaceAll("%CONNECT_SRC%", t.site.connect) : html);
  await Bun.write(join(t.out, "index.html"), csp(await readFile(join(t.src, "index.html"), "utf8")));
  const pages = ["index.html"];
  if (t.site?.notFound) {
    await Bun.write(join(t.out, "404.html"), csp(await readFile(join(t.src, "404.html"), "utf8")));
    pages.push("404.html");
  }
  const images: string[] = [];
  if (t.site) {
    await mkdir(join(t.out, "img"), { recursive: true });
    for (const f of (await readdir(join(t.src, "img"))).sort()) {
      if (!/^[a-z0-9-]+\.webp$/.test(f)) throw Error(`unexpected image ${f}`);
      await copyFile(join(t.src, "img", f), join(t.out, "img", f));
      images.push(`img/${f}`);
    }
  }

  // Guard the strict CSP: no inline script, no inline style, no eval, no remote
  // URLs. Remote origins may appear in HTML only as the CSP's avatar host and
  // the API origin.
  const app = await readFile(join(t.out, "app.js"), "utf8");
  const style = await readFile(join(t.out, "style.css"), "utf8");
  const remote = /https?:\/\/(?!www\.w3\.org\/)/i;
  const stray = t.scriptHosts
    ? (app.match(/https?:\/\/[^\s"'`\\)<>]*/gi) ?? []).filter((u) => !t.scriptHosts!.some((h) => u.startsWith(h)))
    : [];
  const problems: (string | false)[] = [
    remote.test(style) && "style.css references a remote URL",
    /@import|url\((?!["']?data:)/i.test(style) && "style.css loads external resources",
    /\beval\(|new Function\(/.test(app) && "app.js uses dynamic code evaluation",
    stray.length > 0 && `app.js references unexpected remote URLs: ${stray.join(", ")}`,
  ];
  for (const page of pages) {
    const html = await readFile(join(t.out, page), "utf8");
    let checked = html;
    if (t.site) {
      checked = checked.replace(new RegExp(`(img-src [^;"]*?) ${AVATARS.replace(/[.]/g, "\\.")}(?=[;"\\s])`), "$1");
      if (t.site.connect.startsWith("https://"))
        checked = checked.replace(`connect-src ${t.site.connect};`, "connect-src;");
    }
    problems.push(
      /<script(?![^>]*\bsrc=)[^>]*>/i.test(html) && `${page} has an inline <script>`,
      /<style\b|\sstyle=/i.test(html) && `${page} has inline styles`,
      remote.test(checked) && `${page} references a remote URL`,
      /%[A-Z_]+%/.test(html) && `${page} has an unfilled placeholder`,
    );
  }
  const found = problems.filter(Boolean);
  if (found.length) throw Error(`${t.name}:\n${found.join("\n")}`);

  for (const f of [...pages, "app.js", "style.css", ...images]) {
    console.log(`${t.name}/${f.padEnd(20)} ${(Bun.file(join(t.out, f)).size / 1024).toFixed(1)} KiB`);
  }
}

for (const t of targets) await build(t);
