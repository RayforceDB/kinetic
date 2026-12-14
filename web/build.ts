// Builds the operator panel into ../panel (app.js, style.css, index.html).
// Output is generated; commit only web/ sources.
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const src = join(import.meta.dir, "src");
const out = join(import.meta.dir, "..", "panel");
await mkdir(out, { recursive: true });

function check(result: Awaited<ReturnType<typeof Bun.build>>, what: string) {
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw Error(`${what} build failed`);
  }
}

const js = await Bun.build({
  entrypoints: [join(src, "main.tsx")],
  outdir: out,
  naming: "app.js",
  target: "browser",
  format: "iife",
  minify: true,
  sourcemap: "none",
  splitting: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
check(js, "Script");

const css = await Bun.build({
  entrypoints: [join(src, "style.css")],
  outdir: out,
  naming: "style.css",
  minify: true,
});
check(css, "Stylesheet");
const font = await readFile(
  join(
    import.meta.dir,
    "node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2",
  ),
);
await Bun.write(
  join(out, "style.css"),
  (await readFile(join(out, "style.css"), "utf8")) +
    `@font-face{font-family:Manrope;font-weight:200 800;src:url(data:font/woff2;base64,${font.toString("base64")})}`,
);

await copyFile(join(src, "index.html"), join(out, "index.html"));

// Guard the strict CSP: no inline script, no inline style, no remote URLs.
const html = await readFile(join(out, "index.html"), "utf8");
const app = await readFile(join(out, "app.js"), "utf8");
const style = await readFile(join(out, "style.css"), "utf8");
const problems = [
  /<script(?![^>]*\bsrc=)[^>]*>/i.test(html) &&
    "index.html has an inline <script>",
  /<style\b|\sstyle=/i.test(html) && "index.html has inline styles",
  /https?:\/\/(?!www\.w3\.org\/)/i.test(html + style) &&
    "HTML/CSS references a remote URL",
  /@import|url\((?!["']?data:)/i.test(style) &&
    "style.css loads external resources",
  /\beval\(|new Function\(/.test(app) && "app.js uses dynamic code evaluation",
].filter(Boolean);
if (problems.length) throw Error(problems.join("\n"));

for (const f of ["index.html", "app.js", "style.css"]) {
  console.log(
    `panel/${f.padEnd(10)} ${(Bun.file(join(out, f)).size / 1024).toFixed(1)} KiB`,
  );
}
