// Builds two static bundles from the same sources:
//   src/            -> ../panel  the operator's private, read-only panel
//   src/site/       -> ../site   the public site
// Each gets index.html, app.js and style.css. Output is generated and committed;
// CI fails if rebuilding changes it.
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const root = import.meta.dir;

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
  /** The only remote origin HTML may mention (avatar images). */
  imgSrc?: string;
}

const targets: Target[] = [
  { name: "panel", src: join(root, "src"), out: join(root, "..", "panel") },
  {
    name: "site",
    src: join(root, "src", "site"),
    out: join(root, "..", "site"),
    imgSrc: "https://avatars.githubusercontent.com",
    scriptHosts: [
      "https://avatars.githubusercontent.com/u/",
      "https://github.com/",
      "https://raw.githubusercontent.com/RayforceDB/kinetic/",
      "https://react.dev/",
      "http://www.w3.org/",
      "https://www.w3.org/",
    ],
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
    define: { "process.env.NODE_ENV": '"production"' },
  });
  check(js, `${t.name} script`);

  const css = await Bun.build({
    entrypoints: [join(t.src, "style.css")],
    outdir: t.out,
    naming: "style.css",
    minify: true,
  });
  check(css, `${t.name} stylesheet`);
  const font = await readFile(
    join(root, "node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2"),
  );
  await Bun.write(
    join(t.out, "style.css"),
    (await readFile(join(t.out, "style.css"), "utf8")) +
      `@font-face{font-family:Manrope;font-weight:200 800;src:url(data:font/woff2;base64,${font.toString("base64")})}`,
  );

  await copyFile(join(t.src, "index.html"), join(t.out, "index.html"));

  // Guard the strict CSP: no inline script, no inline style, no eval, no remote
  // URLs. The only remote origin allowed is the site's avatar host, and only in
  // the CSP's img-src of index.html.
  const html = await readFile(join(t.out, "index.html"), "utf8");
  const app = await readFile(join(t.out, "app.js"), "utf8");
  const style = await readFile(join(t.out, "style.css"), "utf8");
  const htmlChecked = t.imgSrc
    ? html.replace(
        new RegExp(`img-src [^;"]*?${t.imgSrc.replace(/[.]/g, "\\.")}(?=[;"\\s])`),
        "img-src",
      )
    : html;
  const remote = /https?:\/\/(?!www\.w3\.org\/)/i;
  const stray = t.scriptHosts
    ? (app.match(/https?:\/\/[^\s"'`\\)<>]*/gi) ?? []).filter(
        (u) => !t.scriptHosts!.some((h) => u.startsWith(h)),
      )
    : [];
  const problems = [
    /<script(?![^>]*\bsrc=)[^>]*>/i.test(html) && "index.html has an inline <script>",
    /<style\b|\sstyle=/i.test(html) && "index.html has inline styles",
    remote.test(htmlChecked + style) && "HTML/CSS references a remote URL",
    /@import|url\((?!["']?data:)/i.test(style) && "style.css loads external resources",
    /\beval\(|new Function\(/.test(app) && "app.js uses dynamic code evaluation",
    stray.length > 0 && `app.js references unexpected remote URLs: ${stray.join(", ")}`,
  ].filter(Boolean);
  if (problems.length) throw Error(`${t.name}:\n${problems.join("\n")}`);

  for (const f of ["index.html", "app.js", "style.css"]) {
    console.log(`${t.name}/${f.padEnd(10)} ${(Bun.file(join(t.out, f)).size / 1024).toFixed(1)} KiB`);
  }
}

for (const t of targets) await build(t);
